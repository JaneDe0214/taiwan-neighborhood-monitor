/**
 * 台灣在地外國人動態資訊頁 × 即時台灣旅遊景點瀏覽器 - 即時情報與北部交通觀光推算引擎
 *
 * 核心能力（零外部 NPM 套件，Pure Node.js 24）：
 * 1. 即時台灣空域國際航班雷達（FlightRadar24 TPE 桃園 / TSA 松山）與進離場人流波段推算
 * 2. 即時台北天氣監測（Open-Meteo）與晴雨室內外動線移轉建議
 * 3. 真實跨國搜尋需求預測（Google Search Autocomplete 5 語 × 3 類 ＋ Wikimedia 5 語近 14 日頁面瀏覽量成長率）
 * 4. 北部 16 大交通車站分時國別模型、10 條移動動脈、12 大住宿熱區與 12 大在台飲食熱點
 * 5. 此刻與未來 1–3 小時動向推演引擎（nowAndNext）
 *
 * 透明口徑：
 * - 所有航班、天氣、搜尋建議與維基瀏覽量皆來自真實公開端點，絕不偽造即時數據
 * - 車站分時國別分數係結合即時航班國別波段、真實旅遊貼文熱度與觀光分時權重推算（非未公開電信信令）
 */

'use strict';

const fs = require('fs');
const path = require('path');

// ============================================================================
// 一、安全設定、有界快取與 HTTP 抓取工具
// ============================================================================

const DEFAULT_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const WIKIMEDIA_UA = 'TaiwanNeighborhoodMonitor/2.0 (https://github.com/taiwan-neighborhood-monitor; taiwan-live-travel-bot)';

function defaultIsDisallowedRedirectHost(hostname) {
  let h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h.includes('%')) h = h.split('%')[0];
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
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h)) {
    return true;
  }
  if (/^(f[cd][0-9a-f]{0,2}:|fe[89ab][0-9a-f]:|0*:0*:0*:0*:0*:0*:0*:[01]$)/i.test(h)) {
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

const intelConfig = {
  isDisallowedRedirectHost: defaultIsDisallowedRedirectHost,
  setBoundedMap: defaultSetBoundedMap,
  translateTexts: null,
  getFeedContext: null,
  snapshotFilePath: path.resolve(__dirname, '..', 'data', 'foreign-pulse.json')
};

function configure(opts = {}) {
  if (typeof opts.isDisallowedRedirectHost === 'function') {
    intelConfig.isDisallowedRedirectHost = opts.isDisallowedRedirectHost;
  }
  if (typeof opts.setBoundedMap === 'function') {
    intelConfig.setBoundedMap = opts.setBoundedMap;
  }
  if (typeof opts.translateTexts === 'function') {
    intelConfig.translateTexts = opts.translateTexts;
  }
  if (typeof opts.getFeedContext === 'function') {
    intelConfig.getFeedContext = opts.getFeedContext;
  }
  if (typeof opts.snapshotFilePath === 'string' && opts.snapshotFilePath.trim()) {
    intelConfig.snapshotFilePath = opts.snapshotFilePath.trim();
  }
}

function isHostBlocked(hostname, customCheck) {
  if (defaultIsDisallowedRedirectHost(hostname)) return true;
  if (intelConfig.isDisallowedRedirectHost(hostname)) return true;
  if (typeof customCheck === 'function' && customCheck(hostname)) return true;
  return false;
}

function assertSafeHttpsUrl(rawUrl, customCheck) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch (_) {
    throw new Error('無效的外部網址格式');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`僅允許 HTTPS 協定: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('網址不可包含憑證資訊');
  }
  if (isHostBlocked(parsed.hostname, customCheck)) {
    throw new Error(`禁止連線至內網或受限主機: ${parsed.hostname}`);
  }
  return parsed;
}

async function readResponseBufferWithLimit(response, maxBytes) {
  const contentLen = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new Error('遠端回應大小超過安全上限');
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error('遠端回應大小超過安全上限');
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
          throw new Error('遠端回應大小超過安全上限');
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  return Buffer.concat(chunks, total);
}

async function safeFetch(rawUrl, options = {}) {
  const {
    headers = {},
    timeoutMs = 7000,
    maxRedirects = 3,
    maxBytes = 4 * 1024 * 1024,
    isDisallowedRedirectHost = null
  } = options;

  let currentUrl = assertSafeHttpsUrl(rawUrl, isDisallowedRedirectHost).toString();
  let hops = 0;

  while (true) {
    const res = await fetch(currentUrl, {
      method: 'GET',
      headers: {
        'User-Agent': DEFAULT_BROWSER_UA,
        ...headers
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });

    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
      try { res.body?.cancel(); } catch (_) {}
      if (hops >= maxRedirects) throw new Error('遠端重新導向次數過多');
      const nextRaw = new URL(res.headers.get('location'), currentUrl).toString();
      currentUrl = assertSafeHttpsUrl(nextRaw, isDisallowedRedirectHost).toString();
      hops += 1;
      continue;
    }

    const buffer = await readResponseBufferWithLimit(res, maxBytes);
    return {
      ok: res.ok,
      status: res.status,
      url: currentUrl,
      buffer,
      text: () => buffer.toString('utf8'),
      json: () => JSON.parse(buffer.toString('utf8'))
    };
  }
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

function getTaiwanClock(nowMs = Date.now()) {
  const tw = new Date(nowMs + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const hour = tw.getUTCHours();
  const taiwanTime = `${tw.getUTCFullYear()}/${pad(tw.getUTCMonth() + 1)}/${pad(tw.getUTCDate())} ${pad(hour)}:${pad(tw.getUTCMinutes())}`;

  let activeSlot = '22-02';
  if (hour >= 6 && hour < 9) activeSlot = '06-09';
  else if (hour >= 9 && hour < 12) activeSlot = '09-12';
  else if (hour >= 12 && hour < 15) activeSlot = '12-15';
  else if (hour >= 15 && hour < 18) activeSlot = '15-18';
  else if (hour >= 18 && hour < 22) activeSlot = '18-22';

  const isoDateHour = `${tw.getUTCFullYear()}-${pad(tw.getUTCMonth() + 1)}-${pad(tw.getUTCDate())}T${pad(hour)}:00`;
  return { taiwanTime, taiwanHour: hour, activeSlot, isoDateHour };
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

// ============================================================================
// 二、客源國字典、150+ 國際機場 IATA 字典與 100+ 航空公司代碼字典
// ============================================================================

const COUNTRY_META = {
  JP: { code: 'JP', name: '日本', flag: '🇯🇵', group: 'JP', lang: 'ja' },
  KR: { code: 'KR', name: '韓國', flag: '🇰🇷', group: 'KR', lang: 'ko' },
  HK: { code: 'HK', name: '香港', flag: '🇭🇰', group: 'HK', lang: 'zh' },
  MO: { code: 'MO', name: '澳門', flag: '🇲🇴', group: 'HK', lang: 'zh' },
  US_EU: { code: 'US_EU', name: '歐美澳', flag: '🇺🇸', group: 'US_EU', lang: 'en' },
  EN: { code: 'EN', name: '歐美英語圈', flag: '🇺🇸', group: 'US_EU', lang: 'en' },
  TH: { code: 'TH', name: '泰國', flag: '🇹🇭', group: 'TH', lang: 'th' },
  VN: { code: 'VN', name: '越南', flag: '🇻🇳', group: 'VN', lang: 'vi' },
  SG_MY: { code: 'SG_MY', name: '星馬東南亞', flag: '🇸🇬', group: 'SG_MY', lang: 'en' },
  SG: { code: 'SG', name: '新加坡', flag: '🇸🇬', group: 'SG_MY', lang: 'en' },
  MY: { code: 'MY', name: '馬來西亞', flag: '🇲🇾', group: 'SG_MY', lang: 'en' },
  PH: { code: 'PH', name: '菲律賓', flag: '🇵🇭', group: 'SG_MY', lang: 'en' },
  ID: { code: 'ID', name: '印尼', flag: '🇮🇩', group: 'SG_MY', lang: 'id' },
  KH: { code: 'KH', name: '柬埔寨', flag: '🇰🇭', group: 'SG_MY', lang: 'en' },
  BN: { code: 'BN', name: '汶萊', flag: '🇧🇳', group: 'SG_MY', lang: 'en' },
  LA: { code: 'LA', name: '寮國', flag: '🇱🇦', group: 'TH', lang: 'en' },
  MM: { code: 'MM', name: '緬甸', flag: '🇲🇲', group: 'TH', lang: 'en' },
  US: { code: 'US', name: '美國', flag: '🇺🇸', group: 'US_EU', lang: 'en' },
  CA: { code: 'CA', name: '加拿大', flag: '🇨🇦', group: 'US_EU', lang: 'en' },
  GB: { code: 'GB', name: '英國', flag: '🇬🇧', group: 'US_EU', lang: 'en' },
  FR: { code: 'FR', name: '法國', flag: '🇫🇷', group: 'US_EU', lang: 'fr' },
  DE: { code: 'DE', name: '德國', flag: '🇩🇪', group: 'US_EU', lang: 'de' },
  NL: { code: 'NL', name: '荷蘭', flag: '🇳🇱', group: 'US_EU', lang: 'en' },
  AT: { code: 'AT', name: '奧地利', flag: '🇦🇹', group: 'US_EU', lang: 'de' },
  IT: { code: 'IT', name: '義大利', flag: '🇮🇹', group: 'US_EU', lang: 'en' },
  CH: { code: 'CH', name: '瑞士', flag: '🇨🇭', group: 'US_EU', lang: 'de' },
  ES: { code: 'ES', name: '西班牙', flag: '🇪🇸', group: 'US_EU', lang: 'es' },
  PT: { code: 'PT', name: '葡萄牙', flag: '🇵🇹', group: 'US_EU', lang: 'en' },
  CZ: { code: 'CZ', name: '捷克', flag: '🇨🇿', group: 'US_EU', lang: 'en' },
  TR: { code: 'TR', name: '土耳其', flag: '🇹🇷', group: 'US_EU', lang: 'en' },
  DK: { code: 'DK', name: '丹麥', flag: '🇩🇰', group: 'US_EU', lang: 'en' },
  SE: { code: 'SE', name: '瑞典', flag: '🇸🇪', group: 'US_EU', lang: 'en' },
  NO: { code: 'NO', name: '挪威', flag: '🇳🇴', group: 'US_EU', lang: 'en' },
  FI: { code: 'FI', name: '芬蘭', flag: '🇫🇮', group: 'US_EU', lang: 'en' },
  IE: { code: 'IE', name: '愛爾蘭', flag: '🇮🇪', group: 'US_EU', lang: 'en' },
  BE: { code: 'BE', name: '比利時', flag: '🇧🇪', group: 'US_EU', lang: 'fr' },
  PL: { code: 'PL', name: '波蘭', flag: '🇵🇱', group: 'US_EU', lang: 'en' },
  HU: { code: 'HU', name: '匈牙利', flag: '🇭🇺', group: 'US_EU', lang: 'en' },
  GR: { code: 'GR', name: '希臘', flag: '🇬🇷', group: 'US_EU', lang: 'en' },
  AU: { code: 'AU', name: '澳洲', flag: '🇦🇺', group: 'US_EU', lang: 'en' },
  NZ: { code: 'NZ', name: '紐西蘭', flag: '🇳🇿', group: 'US_EU', lang: 'en' },
  GU: { code: 'GU', name: '關島', flag: '🇬🇺', group: 'US_EU', lang: 'en' },
  PW: { code: 'PW', name: '帛琉', flag: '🇵🇼', group: 'US_EU', lang: 'en' },
  AE: { code: 'AE', name: '阿聯', flag: '🇦🇪', group: 'US_EU', lang: 'en' },
  QA: { code: 'QA', name: '卡達', flag: '🇶🇦', group: 'US_EU', lang: 'en' },
  SA: { code: 'SA', name: '沙烏地阿拉伯', flag: '🇸🇦', group: 'US_EU', lang: 'en' },
  IN: { code: 'IN', name: '印度', flag: '🇮🇳', group: 'SG_MY', lang: 'en' },
  NP: { code: 'NP', name: '尼泊爾', flag: '🇳🇵', group: 'SG_MY', lang: 'en' },
  LK: { code: 'LK', name: '斯里蘭卡', flag: '🇱🇰', group: 'SG_MY', lang: 'en' },
  CN: { code: 'CN', name: '中國大陸', flag: '🇨🇳', group: 'HK', lang: 'zh' },
  TW: { code: 'TW', name: '台灣', flag: '🇹🇼', group: 'TW', lang: 'zh' },
  OTHER: { code: 'OTHER', name: '其他國際', flag: '🌐', group: 'US_EU', lang: 'en' }
};

const STATION_COUNTRY_GROUPS = ['JP', 'KR', 'HK', 'US_EU', 'TH', 'VN', 'SG_MY'];

// 台灣國內線機場代碼集合（彼此互飛絕不計入外籍國際航班）
const TW_DOMESTIC_IATAS = new Set([
  'TPE', 'TSA', 'KHH', 'RMQ', 'TNN', 'HUN', 'TTT',
  'MZG', 'KNH', 'LZN', 'MFK', 'CYI', 'PIF', 'GNI', 'KYD', 'CMJ', 'WOT'
]);

const TAIWAN_INTL_GATEWAYS = {
  TPE: { iata: 'TPE', name: '桃園國際機場', region: 'north', lat: 25.0777, lon: 121.2328 },
  TSA: { iata: 'TSA', name: '台北松山機場', region: 'north', lat: 25.0694, lon: 121.5522 },
  KHH: { iata: 'KHH', name: '高雄國際機場 (小港)', region: 'south', lat: 22.5771, lon: 120.3500 },
  RMQ: { iata: 'RMQ', name: '台中清泉崗國際機場', region: 'central', lat: 24.2647, lon: 120.6206 }
};
const NORTH_GATEWAY_COORDS = TAIWAN_INTL_GATEWAYS;

// 150+ 國際機場 IATA 對應 [繁體中文機場名, 國家代碼]
const AIRPORT_RAW_LIST = [
  // 日本 (35)
  ['NRT', '東京成田', 'JP'], ['HND', '東京羽田', 'JP'], ['KIX', '大阪關西', 'JP'],
  ['ITM', '大阪伊丹', 'JP'], ['UKB', '神戶', 'JP'], ['NGO', '名古屋中部', 'JP'],
  ['CTS', '札幌新千歲', 'JP'], ['FUK', '福岡', 'JP'], ['OKA', '沖繩那霸', 'JP'],
  ['SDJ', '仙台', 'JP'], ['HIJ', '廣島', 'JP'], ['OKJ', '岡山', 'JP'],
  ['TAK', '高松', 'JP'], ['KMJ', '熊本', 'JP'], ['KOJ', '鹿兒島', 'JP'],
  ['KKJ', '北九州', 'JP'], ['NGS', '長崎', 'JP'], ['KMQ', '小松', 'JP'],
  ['ISG', '石垣島', 'JP'], ['MMY', '宮古島', 'JP'], ['MYJ', '愛媛松山', 'JP'],
  ['HKD', '函館', 'JP'], ['AKJ', '旭川', 'JP'], ['OIT', '大分', 'JP'],
  ['KMI', '宮崎', 'JP'], ['IBR', '茨城', 'JP'], ['TOY', '富山', 'JP'],
  ['FSZ', '靜岡', 'JP'], ['KIJ', '新潟', 'JP'], ['AXT', '秋田', 'JP'],
  ['AOJ', '青森', 'JP'], ['HNA', '花卷', 'JP'], ['KCZ', '高知', 'JP'],
  ['TKS', '德島', 'JP'], ['HSG', '佐賀', 'JP'], ['YGJ', '米子', 'JP'],

  // 韓國 (10)
  ['ICN', '首爾仁川', 'KR'], ['GMP', '首爾金浦', 'KR'], ['PUS', '釜山金海', 'KR'],
  ['CJU', '濟州', 'KR'], ['TAE', '大邱', 'KR'], ['CJJ', '清州', 'KR'],
  ['MWX', '務安', 'KR'], ['RSU', '麗水', 'KR'], ['USN', '蔚山', 'KR'],
  ['YNY', '襄陽', 'KR'],

  // 港澳 (2)
  ['HKG', '香港赤鱲角', 'HK'], ['MFM', '澳門', 'MO'],

  // 泰國 (9)
  ['BKK', '曼谷素萬那普', 'TH'], ['DMK', '曼谷廊曼', 'TH'], ['CNX', '清邁', 'TH'],
  ['HKT', '普吉島', 'TH'], ['USM', '蘇美島', 'TH'], ['KBV', '喀比', 'TH'],
  ['HDY', '合艾', 'TH'], ['UTP', '芭達雅烏打拋', 'TH'], ['CEI', '清萊', 'TH'],

  // 越南 (9)
  ['SGN', '胡志明市新山一', 'VN'], ['HAN', '河內內排', 'VN'], ['DAD', '峴港', 'VN'],
  ['PQC', '富國島', 'VN'], ['CXR', '芽莊金蘭', 'VN'], ['HPH', '海防', 'VN'],
  ['VCA', '芹苴', 'VN'], ['HUI', '順化', 'VN'], ['DLI', '大叻', 'VN'],

  // 新加坡與馬來西亞 (10)
  ['SIN', '新加坡樟宜', 'SG'], ['XSP', '新加坡實里達', 'SG'],
  ['KUL', '吉隆坡', 'MY'], ['SZB', '吉隆坡梳邦', 'MY'], ['PEN', '檳城', 'MY'],
  ['BKI', '沙巴亞庇', 'MY'], ['KCH', '古晉', 'MY'], ['LGK', '蘭卡威', 'MY'],
  ['JHB', '新山', 'MY'], ['MYY', '美里', 'MY'],

  // 菲律賓 (9)
  ['MNL', '馬尼拉', 'PH'], ['CEB', '宿霧', 'PH'], ['CRK', '克拉克', 'PH'],
  ['DVO', '達沃', 'PH'], ['ILO', '怡朗', 'PH'], ['KLO', '卡利博長灘', 'PH'],
  ['MPH', '卡蒂克蘭長灘', 'PH'], ['TAG', '薄荷島', 'PH'], ['LAO', '佬沃', 'PH'],

  // 印尼與中南半島 (14)
  ['CGK', '雅加達蘇加諾', 'ID'], ['DPS', '峇里島登巴薩', 'ID'], ['SUB', '泗水', 'ID'],
  ['KNO', '棉蘭', 'ID'], ['UPG', '望加錫', 'ID'], ['YIA', '日惹', 'ID'],
  ['BPN', '峇里巴板', 'ID'],
  ['PNH', '金邊', 'KH'], ['SAI', '暹粒吳哥', 'KH'], ['REP', '暹粒', 'KH'],
  ['VTE', '永珍', 'LA'], ['LPQ', '龍坡邦', 'LA'], ['RGN', '仰光', 'MM'],
  ['BWN', '汶萊斯里巴加灣', 'BN'],

  // 北美 (24)
  ['LAX', '洛杉磯', 'US'], ['SFO', '舊金山', 'US'], ['ONT', '洛杉磯安大略', 'US'],
  ['SEA', '西雅圖', 'US'], ['JFK', '紐約甘迺迪', 'US'], ['EWR', '紐約紐華克', 'US'],
  ['ORD', '芝加哥歐海爾', 'US'], ['IAH', '休士頓', 'US'], ['DFW', '達拉斯', 'US'],
  ['BOS', '波士頓', 'US'], ['IAD', '華盛頓杜勒斯', 'US'], ['ATL', '亞特蘭大', 'US'],
  ['HNL', '夏威夷檀香山', 'US'], ['GUM', '關島', 'GU'], ['LAS', '拉斯維加斯', 'US'],
  ['PHX', '鳳凰城', 'US'], ['DEN', '丹佛', 'US'], ['MIA', '邁阿密', 'US'],
  ['SJC', '聖荷西', 'US'], ['SAN', '聖地牙哥', 'US'], ['ANC', '安克拉治', 'US'],
  ['YVR', '溫哥華', 'CA'], ['YYZ', '多倫多', 'CA'], ['YUL', '蒙特婁', 'CA'],

  // 歐洲 (26)
  ['LHR', '倫敦希斯洛', 'GB'], ['LGW', '倫敦蓋威克', 'GB'], ['MAN', '曼徹斯特', 'GB'],
  ['AMS', '阿姆斯特丹', 'NL'], ['CDG', '巴黎戴高樂', 'FR'], ['ORY', '巴黎奧利', 'FR'],
  ['FRA', '法蘭克福', 'DE'], ['MUC', '慕尼黑', 'DE'], ['BER', '柏林', 'DE'],
  ['VIE', '維也納', 'AT'], ['ZRH', '蘇黎世', 'CH'], ['GVA', '日內瓦', 'CH'],
  ['FCO', '羅馬達文西', 'IT'], ['MXP', '米蘭馬爾彭薩', 'IT'], ['VCE', '威尼斯', 'IT'],
  ['MAD', '馬德里', 'ES'], ['BCN', '巴塞隆納', 'ES'], ['LIS', '里斯本', 'PT'],
  ['PRG', '布拉格', 'CZ'], ['IST', '伊斯坦堡', 'TR'], ['CPH', '哥本哈根', 'DK'],
  ['ARN', '斯德哥爾摩', 'SE'], ['OSL', '奧斯陸', 'NO'], ['HEL', '赫爾辛基', 'FI'],
  ['BRU', '布魯塞爾', 'BE'], ['DUB', '都柏林', 'IE'],

  // 大洋洲與太平洋 (10)
  ['SYD', '雪梨', 'AU'], ['MEL', '墨爾本', 'AU'], ['BNE', '布里斯本', 'AU'],
  ['PER', '伯斯', 'AU'], ['ADL', '阿得雷德', 'AU'], ['AKL', '奧克蘭', 'NZ'],
  ['CHC', '基督城', 'NZ'], ['WLG', '威靈頓', 'NZ'], ['ROR', '帛琉', 'PW'],
  ['SPN', '塞班島', 'US'],

  // 中東與南亞 (10)
  ['DXB', '杜拜', 'AE'], ['AUH', '阿布達比', 'AE'], ['DOH', '杜哈', 'QA'],
  ['RUH', '利雅德', 'SA'], ['DEL', '新德里', 'IN'], ['BOM', '孟買', 'IN'],
  ['BLR', '班加羅爾', 'IN'], ['MAA', '清奈', 'IN'], ['KTM', '加德滿都', 'NP'],
  ['CMB', '可倫坡', 'LK'],

  // 中國大陸直航門戶 (22)
  ['PVG', '上海浦東', 'CN'], ['SHA', '上海虹橋', 'CN'], ['PEK', '北京首都', 'CN'],
  ['PKX', '北京大興', 'CN'], ['CAN', '廣州白雲', 'CN'], ['SZX', '深圳寶安', 'CN'],
  ['XMN', '廈門高崎', 'CN'], ['FOC', '福州長樂', 'CN'], ['HGH', '杭州蕭山', 'CN'],
  ['NKG', '南京祿口', 'CN'], ['CTU', '成都雙流', 'CN'], ['TFU', '成都天府', 'CN'],
  ['CKG', '重慶江北', 'CN'], ['WUH', '武漢天河', 'CN'], ['XIY', '西安咸陽', 'CN'],
  ['TAO', '青島膠東', 'CN'], ['NGB', '寧波櫟社', 'CN'], ['WNZ', '溫州龍灣', 'CN'],
  ['CSX', '長沙黃花', 'CN'], ['KMG', '昆明長水', 'CN'], ['TSN', '天津濱海', 'CN'],
  ['DLC', '大連周水子', 'CN'], ['CGO', '鄭州新鄭', 'CN']
];

const AIRPORT_DICT = Object.create(null);
for (const [iata, name, countryCode] of AIRPORT_RAW_LIST) {
  const cMeta = COUNTRY_META[countryCode] || COUNTRY_META.OTHER;
  AIRPORT_DICT[iata] = {
    iata,
    name,
    countryCode,
    countryName: cMeta.name,
    flag: cMeta.flag,
    group: cMeta.group
  };
}

// 100+ 航空公司代碼對照繁體中文名稱（ICAO 3碼 + IATA 2碼）
const AIRLINE_DICT = {
  // 台灣籍
  CAL: '中華航空', CI: '中華航空',
  EVA: '長榮航空', BR: '長榮航空',
  SJX: '星宇航空', JX: '星宇航空',
  TTW: '台灣虎航', IT: '台灣虎航',
  MDA: '華信航空', AE: '華信航空',
  UIA: '立榮航空', B7: '立榮航空',
  // 港澳
  CPA: '國泰航空', CX: '國泰航空',
  HKE: '香港快運', UO: '香港快運',
  CRK: '香港航空', HX: '香港航空',
  HGB: '大灣區航空', HB: '大灣區航空',
  AMU: '澳門航空', NX: '澳門航空',
  // 日本
  JAL: '日本航空', JL: '日本航空',
  ANA: '全日空', NH: '全日空',
  APJ: '樂桃航空', MM: '樂桃航空',
  JJP: '捷星日本', GK: '捷星日本',
  TZP: 'ZIPAIR 東京', ZG: 'ZIPAIR 東京',
  SFJ: '星悅航空', '7G': '星悅航空',
  SKY: '天馬航空', BC: '天馬航空',
  // 韓國
  KAL: '大韓航空', KE: '大韓航空',
  AAR: '韓亞航空', OZ: '韓亞航空',
  JJA: '濟州航空', '7C': '濟州航空',
  JNA: '真航空', LJ: '真航空',
  TWB: '德威航空', TW: '德威航空',
  ABL: '釜山航空', BX: '釜山航空',
  ESR: '易斯達航空', ZE: '易斯達航空',
  EOK: '可依航空', RF: '可依航空',
  APZ: '普萊米婭航空', YP: '普萊米婭航空',
  ASV: '首爾航空', RS: '首爾航空',
  // 泰國
  THA: '泰國國際航空', TG: '泰國國際航空',
  TLM: '泰國獅航', SL: '泰國獅航',
  AIQ: '泰國亞洲航空', FD: '泰國亞洲航空',
  TAX: '泰亞航長途', XJ: '泰亞航長途',
  TVJ: '泰越捷航空', VZ: '泰越捷航空',
  BKP: '曼谷航空', PG: '曼谷航空',
  NOK: '酷鳥航空', DD: '酷鳥航空',
  // 越南
  HVN: '越南航空', VN: '越南航空',
  VJC: '越捷航空', VJ: '越捷航空',
  BAV: '越竹航空', QH: '越竹航空',
  VAG: '越旅航空', VU: '越旅航空',
  // 星馬菲印
  SIA: '新加坡航空', SQ: '新加坡航空',
  TGW: '酷航', TR: '酷航',
  JSA: '捷星亞洲', '3K': '捷星亞洲',
  MAS: '馬來西亞航空', MH: '馬來西亞航空',
  AXM: '亞洲航空', AK: '亞洲航空',
  XAX: '全亞航', D7: '全亞航',
  MXD: '峇迪航空', OD: '峇迪航空',
  PAL: '菲律賓航空', PR: '菲律賓航空',
  CEB: '宿霧太平洋航空', '5J': '宿霧太平洋航空',
  APG: '菲律賓亞航', Z2: '菲律賓亞航',
  GAP: '菲航快運', '2P': '菲航快運',
  RBA: '汶萊皇家航空', BI: '汶萊皇家航空',
  GIA: '嘉魯達印尼航空', GA: '嘉魯達印尼航空',
  // 美加歐澳中東
  UAL: '聯合航空', UA: '聯合航空',
  DAL: '達美航空', DL: '達美航空',
  AAL: '美國航空', AA: '美國航空',
  ACA: '加拿大航空', AC: '加拿大航空',
  KLM: '荷蘭皇家航空', KL: '荷蘭皇家航空',
  AFR: '法國航空', AF: '法國航空',
  DLH: '德國漢莎航空', LH: '德國漢莎航空',
  BAW: '英國航空', BA: '英國航空',
  THY: '土耳其航空', TK: '土耳其航空',
  UAE: '阿聯酋航空', EK: '阿聯酋航空',
  QTR: '卡達航空', QR: '卡達航空',
  ETD: '阿提哈德航空', EY: '阿提哈德航空',
  ANZ: '紐西蘭航空', NZ: '紐西蘭航空',
  QFA: '澳洲航空', QF: '澳洲航空',
  // 中國大陸民航
  CCA: '中國國際航空', CA: '中國國際航空',
  CES: '中國東方航空', MU: '中國東方航空',
  CSN: '中國南方航空', CZ: '中國南方航空',
  CXA: '廈門航空', MF: '廈門航空',
  CHH: '海南航空', HU: '海南航空',
  CSZ: '深圳航空', ZH: '深圳航空',
  DKH: '吉祥航空', HO: '吉祥航空',
  CQH: '春秋航空', '9C': '春秋航空',
  CSC: '四川航空', '3U': '四川航空',
  CDG: '山東航空', SC: '山東航空'
};

// 純貨運航空與純貨機型號（排除於外籍旅客推算之外）
const CARGO_AIRLINE_CODES = new Set([
  'FDX', 'FX', 'UPS', '5X', 'CLX', 'CV', 'GTI', '5Y', 'PAC', 'PO', 'CKS', 'K4',
  'NCA', 'KZ', 'BOX', '3S', 'DHK', 'D0', 'ABW', 'RU', 'SQC', 'AHK', 'LD',
  'KZR', 'ATN', '8C', 'GEC', 'QY', 'MPH', 'MP', 'AZG', '7L', 'CKK', 'CK',
  'YZR', 'Y8', 'CSS', 'O3', 'CAO', 'CJT', 'W8', 'RH', 'HKC', 'KJ', 'AIH',
  'CYZ', 'CF'
]);

const CARGO_AIRCRAFT_RE = /^(B74F|B77F|B77L|B76F|B75F|B73F|A33F|A306|MD1F|MD11|DC10|B744F|B748F|A30F)$/i;

function isLikelyCargoFlight(flightNo, callsign, airlineIcao, acCode) {
  const icao = String(airlineIcao || '').toUpperCase();
  const iata = String(flightNo || '').slice(0, 2).toUpperCase();
  const csPrefix = String(callsign || '').slice(0, 3).toUpperCase();
  if (CARGO_AIRLINE_CODES.has(icao) || CARGO_AIRLINE_CODES.has(iata) || CARGO_AIRLINE_CODES.has(csPrefix)) {
    return true;
  }
  if (acCode && CARGO_AIRCRAFT_RE.test(acCode)) return true;
  // 華航 CI5xxx 與長榮 BR6xxx 屬固定全貨機班號區段
  if (/^(CI5\d{3}|CAL5\d{3}|BR6\d{2,3}|EVA6\d{2,3})$/i.test(flightNo || callsign)) {
    return true;
  }
  return false;
}

function resolveAirlineName(flightNo, callsign, airlineIcao) {
  const fn = String(flightNo || '').trim().toUpperCase();
  const iata = fn.slice(0, 2);
  // 若具標準 2 碼 IATA 商業班號（例如 AE992 華信、IT201 台灣虎航），優先對應 IATA 名稱，避免濕租/共掛 callsign 造成「AE 顯示中華航空」矛盾
  if (/^[A-Z0-9]{2}\d{1,4}[A-Z]?$/.test(fn) && AIRLINE_DICT[iata]) {
    return AIRLINE_DICT[iata];
  }
  const icao = String(airlineIcao || '').trim().toUpperCase() || String(callsign || '').trim().slice(0, 3).toUpperCase();
  if (AIRLINE_DICT[icao]) return AIRLINE_DICT[icao];
  if (AIRLINE_DICT[iata]) return AIRLINE_DICT[iata];
  return icao || iata || '國際民航';
}

function resolveAirportInfo(iata) {
  const code = String(iata || '').trim().toUpperCase();
  if (!code) {
    return { iata: '', name: '國際機場', countryCode: 'OTHER', countryName: '其他國際', flag: '🌐', group: 'US_EU' };
  }
  if (AIRPORT_DICT[code]) return AIRPORT_DICT[code];
  return { iata: code, name: code, countryCode: 'OTHER', countryName: '其他國際', flag: '🌐', group: 'US_EU' };
}

// ============================================================================
// 三、靜態參考結構：北部 16 大車站、10 條移動路線、12 住宿熱區、12 飲食熱點
// ============================================================================

const TIME_SLOTS = [
  { id: '06-09', label: '06–09 早班與早餐' },
  { id: '09-12', label: '09–12 觀光出發' },
  { id: '12-15', label: '12–15 午間美食與Check-in' },
  { id: '15-18', label: '15–18 夕照山城與進城' },
  { id: '18-22', label: '18–22 夜市晚餐尖峰' },
  { id: '22-02', label: '22–02 紅眼班機與消夜' }
];

// 各客源國在 6 個時段的典型旅遊作息微調倍率（反映紅眼班機、夜生活與早出偏好）
const COUNTRY_SLOT_MOD = {
  JP:    { '06-09': 0.96, '09-12': 1.06, '12-15': 1.08, '15-18': 1.04, '18-22': 0.98, '22-02': 0.78 },
  KR:    { '06-09': 0.92, '09-12': 1.02, '12-15': 1.04, '15-18': 1.08, '18-22': 1.10, '22-02': 1.02 },
  HK:    { '06-09': 0.85, '09-12': 0.96, '12-15': 1.06, '15-18': 1.06, '18-22': 1.12, '22-02': 1.10 },
  US_EU: { '06-09': 1.02, '09-12': 1.05, '12-15': 1.02, '15-18': 1.04, '18-22': 1.02, '22-02': 0.92 },
  TH:    { '06-09': 1.04, '09-12': 1.04, '12-15': 1.02, '15-18': 1.06, '18-22': 1.08, '22-02': 0.96 },
  VN:    { '06-09': 1.02, '09-12': 1.02, '12-15': 1.00, '15-18': 1.02, '18-22': 1.04, '22-02': 0.90 },
  SG_MY: { '06-09': 0.90, '09-12': 1.00, '12-15': 1.05, '15-18': 1.06, '18-22': 1.10, '22-02': 1.04 }
};

// 北部 16 大核心交通車站靜態基準（執行期將疊加即時航班波段、景點打卡與台北天氣動態推算）
const NORTH_STATIONS = [
  {
    id: 'st-a12',
    name: '機捷 A12 機場第一航廈站',
    enName: 'Taoyuan Airport T1 (A12)',
    city: '桃園市',
    system: '桃園機場捷運',
    systemType: 'airport_mrt',
    lat: 25.0815,
    lon: 121.2367,
    isAirportHub: true,
    outdoorSensitive: false,
    baseSlotScores: { '06-09': 76, '09-12': 82, '12-15': 88, '15-18': 92, '18-22': 84, '22-02': 74 },
    countryAffinity: { JP: 0.96, KR: 1.02, HK: 1.05, US_EU: 0.82, TH: 1.08, VN: 1.04, SG_MY: 1.02 },
    topCountries: ['HK', 'TH', 'KR', 'JP', 'SG_MY'],
    nearbySpots: ['taoyuan-airport'],
    keyRoutes: ['直達車 35 分鐘抵 A1 台北車站', '普通車往 A18 高鐵桃園站轉南下', '國光客運 1819 直達台北'],
    typicalReason: '亞洲廉航、港澳與東南亞入境旅客主要航廈，出關後首波集中於機捷與客運月台',
    camKeywords: ['桃園機場', '機場', '大園', '桃園']
  },
  {
    id: 'st-a13',
    name: '機捷 A13 機場第二航廈站',
    enName: 'Taoyuan Airport T2 (A13)',
    city: '桃園市',
    system: '桃園機場捷運',
    systemType: 'airport_mrt',
    lat: 25.0772,
    lon: 121.2323,
    isAirportHub: true,
    outdoorSensitive: false,
    baseSlotScores: { '06-09': 82, '09-12': 84, '12-15': 90, '15-18': 94, '18-22': 86, '22-02': 80 },
    countryAffinity: { JP: 1.08, KR: 0.96, HK: 0.95, US_EU: 1.12, TH: 0.92, VN: 0.94, SG_MY: 1.04 },
    topCountries: ['JP', 'US_EU', 'SG_MY', 'KR', 'HK'],
    nearbySpots: ['taoyuan-airport'],
    keyRoutes: ['直達車 38 分鐘直奔台北車站', '機捷南下 19 分鐘抵 A18 高鐵桃園站', '雙語外籍計程車排班處'],
    typicalReason: '長榮、華航歐美澳長程與日籍傳統航空主力航廈，清晨與午後兩波進城最密集',
    camKeywords: ['桃園機場', '機場', '青埔', '桃園']
  },
  {
    id: 'st-a1',
    name: '機捷 A1 台北車站（三鐵共構樞紐）',
    enName: 'Taipei Main Station (A1 / HSR / TRA / MRT)',
    city: '台北市',
    system: '機捷 / 高鐵 / 台鐵 / 北捷板南與紅線',
    systemType: 'hub',
    lat: 25.0478,
    lon: 121.5170,
    isAirportHub: true,
    outdoorSensitive: false,
    baseSlotScores: { '06-09': 72, '09-12': 90, '12-15': 92, '15-18': 95, '18-22': 88, '22-02': 64 },
    countryAffinity: { JP: 1.06, KR: 1.04, HK: 1.06, US_EU: 1.04, TH: 1.00, VN: 0.96, SG_MY: 1.04 },
    topCountries: ['JP', 'HK', 'KR', 'US_EU', 'SG_MY'],
    nearbySpots: ['ximending', 'dadaocheng', 'cks-memorial'],
    keyRoutes: ['A1 市區預辦登機與行李託運', '高鐵南下台中/台南/高雄', '台鐵東行往瑞芳九份與宜蘭花蓮'],
    typicalReason: '全台灣外國自由行最大轉乘心臟，串聯機場進城、預辦登機與環島雙鐵出發',
    camKeywords: ['台北車站', '忠孝西路', '北門', '台北']
  },
  {
    id: 'st-a18',
    name: '高鐵桃園站（機捷 A18 轉乘）',
    enName: 'THSR Taoyuan / Airport MRT A18',
    city: '桃園市',
    system: '台灣高鐵 / 桃園機場捷運',
    systemType: 'hsr',
    lat: 25.0129,
    lon: 121.2147,
    isAirportHub: true,
    outdoorSensitive: false,
    baseSlotScores: { '06-09': 54, '09-12': 78, '12-15': 82, '15-18': 86, '18-22': 74, '22-02': 44 },
    countryAffinity: { JP: 0.94, KR: 0.88, HK: 1.04, US_EU: 0.98, TH: 0.92, VN: 0.96, SG_MY: 1.08 },
    topCountries: ['SG_MY', 'HK', 'US_EU', 'JP', 'VN'],
    nearbySpots: ['taoyuan-airport'],
    keyRoutes: ['機場入境 19 分鐘轉高鐵往台中/台南/左營', '步行直達華泰名品城與 Xpark 水族館'],
    typicalReason: '入境直接跳過台北南下中南部、或離境前順遊青埔 Outlet 的外籍旅客核心轉乘點',
    camKeywords: ['青埔', '高鐵桃園', '桃園']
  },
  {
    id: 'st-ximen',
    name: '捷運西門站',
    enName: 'Ximen MRT',
    city: '台北市',
    system: '北捷板南線 / 松山新店線',
    systemType: 'mrt',
    lat: 25.0421,
    lon: 121.5082,
    isAirportHub: false,
    outdoorSensitive: false,
    baseSlotScores: { '06-09': 36, '09-12': 64, '12-15': 82, '15-18': 88, '18-22': 98, '22-02': 76 },
    countryAffinity: { JP: 0.92, KR: 1.12, HK: 1.14, US_EU: 0.90, TH: 1.12, VN: 1.00, SG_MY: 1.10 },
    topCountries: ['HK', 'KR', 'TH', 'SG_MY', 'JP'],
    nearbySpots: ['ximending', 'longshan-temple'],
    keyRoutes: ['板南線 2 分鐘直達台北車站', '松山線 1 站往北門大稻埕／2 站往中山', '九份十分一日團集合上車點'],
    typicalReason: '全台最高密度外國自由行住宿、消夜小吃與伴手禮採買集散地，晚間熱度稱冠',
    camKeywords: ['西門', '萬華', '中華路', '台北車站']
  },
  {
    id: 'st-101',
    name: '捷運台北101/世貿站',
    enName: 'Taipei 101 / World Trade Center MRT',
    city: '台北市',
    system: '北捷淡水信義線',
    systemType: 'mrt',
    lat: 25.0330,
    lon: 121.5637,
    isAirportHub: false,
    outdoorSensitive: false,
    baseSlotScores: { '06-09': 30, '09-12': 74, '12-15': 88, '15-18': 94, '18-22': 92, '22-02': 48 },
    countryAffinity: { JP: 1.06, KR: 1.08, HK: 0.98, US_EU: 1.12, TH: 1.04, VN: 1.08, SG_MY: 1.02 },
    topCountries: ['US_EU', 'KR', 'VN', 'JP', 'TH'],
    nearbySpots: ['taipei-101', 'xiangshan'],
    keyRoutes: ['4 號出口直達台北101觀景台與鼎泰豐', '續搭 1 站至象山站登高拍夕陽夜景', '淡水信義線直達東門與士林'],
    typicalReason: '全體外籍訪客首次來台必訪地標，午後觀景、百貨用餐與雨天室內備案人潮最集中',
    camKeywords: ['101', '信義', '象山', '市府', '台北']
  },
  {
    id: 'st-zhongshan',
    name: '捷運中山站',
    enName: 'Zhongshan MRT',
    city: '台北市',
    system: '北捷淡水信義線 / 松山新店線',
    systemType: 'mrt',
    lat: 25.0527,
    lon: 121.5204,
    isAirportHub: false,
    outdoorSensitive: false,
    baseSlotScores: { '06-09': 34, '09-12': 62, '12-15': 84, '15-18': 90, '18-22': 92, '22-02': 52 },
    countryAffinity: { JP: 1.18, KR: 1.08, HK: 1.04, US_EU: 0.92, TH: 0.94, VN: 0.86, SG_MY: 0.96 },
    topCountries: ['JP', 'KR', 'HK', 'SG_MY', 'US_EU'],
    nearbySpots: ['ningxia-night-market', 'dadaocheng'],
    keyRoutes: ['步行 8 分鐘至寧夏夜市', '赤峰街與心中山線形公園文創逛街', '日系商旅大倉久和／老爺飯店聚落'],
    typicalReason: '日本與韓國年輕自由行最愛文青選物、咖啡甜點與日系商旅核心圈',
    camKeywords: ['中山', '南京西路', '寧夏', '台北']
  },
  {
    id: 'st-dongmen',
    name: '捷運東門站（永康街）',
    enName: 'Dongmen MRT (Yongkang St.)',
    city: '台北市',
    system: '北捷淡水信義線 / 中和新蘆線',
    systemType: 'mrt',
    lat: 25.0338,
    lon: 121.5287,
    isAirportHub: false,
    outdoorSensitive: false,
    baseSlotScores: { '06-09': 32, '09-12': 70, '12-15': 94, '15-18': 86, '18-22': 84, '22-02': 30 },
    countryAffinity: { JP: 1.18, KR: 1.12, HK: 1.00, US_EU: 1.08, TH: 0.96, VN: 0.90, SG_MY: 0.98 },
    topCountries: ['JP', 'KR', 'US_EU', 'HK', 'SG_MY'],
    nearbySpots: ['yongkang-street', 'cks-memorial'],
    keyRoutes: ['5 號出口步行 2 分鐘抵永康街美食區', '紅線 1 站抵中正紀念堂／4 站抵台北101'],
    typicalReason: '小籠包、牛肉麵、芒果冰與茶藝館一級戰區，午間 12–15 與傍晚排隊外籍客極多',
    camKeywords: ['永康', '東門', '大安', '台北']
  },
  {
    id: 'st-jiantan',
    name: '捷運劍潭站（士林夜市）',
    enName: 'Jiantan MRT (Shilin Night Market)',
    city: '台北市',
    system: '北捷淡水信義線',
    systemType: 'mrt',
    lat: 25.0849,
    lon: 121.5250,
    isAirportHub: false,
    outdoorSensitive: true,
    baseSlotScores: { '06-09': 20, '09-12': 38, '12-15': 46, '15-18': 74, '18-22': 96, '22-02': 64 },
    countryAffinity: { JP: 1.02, KR: 1.06, HK: 1.04, US_EU: 1.02, TH: 1.04, VN: 1.02, SG_MY: 1.08 },
    topCountries: ['SG_MY', 'KR', 'HK', 'TH', 'JP'],
    nearbySpots: ['shilin-night-market', 'npm'],
    keyRoutes: ['1 號出口步行 4 分鐘直抵士林夜市', '轉搭紅 30 / 260 公車往故宮與陽明山'],
    typicalReason: '台北知名度最高觀光夜市入口，傍晚 17:30 起湧現大批各國美食與逛街人潮',
    camKeywords: ['士林', '劍潭', '夜市', '台北']
  },
  {
    id: 'st-songshan',
    name: '捷運松山站（饒河街夜市）',
    enName: 'Songshan MRT / TRA (Raohe Market)',
    city: '台北市',
    system: '北捷松山新店線 / 台鐵縱貫線',
    systemType: 'mrt',
    lat: 25.0497,
    lon: 121.5778,
    isAirportHub: false,
    outdoorSensitive: true,
    baseSlotScores: { '06-09': 24, '09-12': 44, '12-15': 48, '15-18': 76, '18-22': 96, '22-02': 60 },
    countryAffinity: { JP: 1.08, KR: 1.06, HK: 1.02, US_EU: 1.12, TH: 1.00, VN: 0.92, SG_MY: 1.04 },
    topCountries: ['US_EU', 'JP', 'KR', 'SG_MY', 'HK'],
    nearbySpots: ['raohe-night-market'],
    keyRoutes: ['5 號出口直對松山慈祐宮與饒河夜市牌樓', '台鐵順遊九份瑞芳返程下車逛夜市首選'],
    typicalReason: '歐美與日韓評選評價最高夜市，許多旅客傍晚從九份搭台鐵回松山站無縫接軌晚餐',
    camKeywords: ['饒河', '松山', '彩虹橋', '台北']
  },
  {
    id: 'st-tamsui',
    name: '捷運淡水站',
    enName: 'Tamsui MRT',
    city: '新北市',
    system: '北捷淡水信義線',
    systemType: 'mrt',
    lat: 25.1678,
    lon: 121.4456,
    isAirportHub: false,
    outdoorSensitive: true,
    baseSlotScores: { '06-09': 22, '09-12': 62, '12-15': 78, '15-18': 94, '18-22': 72, '22-02': 22 },
    countryAffinity: { JP: 1.08, KR: 1.12, HK: 1.06, US_EU: 0.92, TH: 1.02, VN: 0.94, SG_MY: 1.00 },
    topCountries: ['KR', 'JP', 'HK', 'TH', 'SG_MY'],
    nearbySpots: ['tamsui'],
    keyRoutes: ['紅線直達免轉車（台北車站約 40 分鐘）', '轉搭渡輪往八里與漁人碼頭看夕陽'],
    typicalReason: '日韓港旅客最愛河岸老街與夕陽拍攝點，午後 14:30 至日落時段人潮最旺',
    camKeywords: ['淡水', '漁人碼頭', '八里', '新北']
  },
  {
    id: 'st-xinbeitou',
    name: '捷運新北投站',
    enName: 'Xinbeitou MRT',
    city: '台北市',
    system: '北捷新北投支線',
    systemType: 'mrt',
    lat: 25.1369,
    lon: 121.5025,
    isAirportHub: false,
    outdoorSensitive: false,
    baseSlotScores: { '06-09': 26, '09-12': 64, '12-15': 78, '15-18': 86, '18-22': 66, '22-02': 24 },
    countryAffinity: { JP: 1.14, KR: 1.00, HK: 1.08, US_EU: 1.04, TH: 0.94, VN: 0.86, SG_MY: 1.06 },
    topCountries: ['JP', 'HK', 'SG_MY', 'US_EU', 'KR'],
    nearbySpots: ['beitou'],
    keyRoutes: ['北投站轉乘溫泉彩繪支線 3 分鐘即達', '常與淡水夕陽排成紅線半日／一日遊'],
    typicalReason: '地熱谷、溫泉博物館與湯屋飯店林立，微涼或雨天時外籍泡湯意願反而走升',
    camKeywords: ['北投', '溫泉', '關渡', '台北']
  },
  {
    id: 'st-beimen',
    name: '捷運北門站（大稻埕／迪化街）',
    enName: 'Beimen MRT (Dadaocheng)',
    city: '台北市',
    system: '北捷松山新店線 / 連通機捷 A1',
    systemType: 'mrt',
    lat: 25.0496,
    lon: 121.5102,
    isAirportHub: false,
    outdoorSensitive: false,
    baseSlotScores: { '06-09': 32, '09-12': 68, '12-15': 82, '15-18': 88, '18-22': 78, '22-02': 38 },
    countryAffinity: { JP: 1.18, KR: 1.02, HK: 1.04, US_EU: 1.04, TH: 0.96, VN: 0.88, SG_MY: 0.98 },
    topCountries: ['JP', 'HK', 'US_EU', 'KR', 'SG_MY'],
    nearbySpots: ['dadaocheng', 'ningxia-night-market'],
    keyRoutes: ['地下連通道步行 5 分鐘銜接機捷 A1', '步行往迪化街採買伴手禮與大稻埕碼頭貨櫃市集'],
    typicalReason: '日本旅客最愛歷史老街、南北貨伴手禮與河岸夕陽微醺聚落，緊鄰機捷進城動線',
    camKeywords: ['大稻埕', '碼頭', '迪化', '北門', '台北']
  },
  {
    id: 'st-longshan',
    name: '捷運龍山寺站',
    enName: 'Longshan Temple MRT',
    city: '台北市',
    system: '北捷板南線',
    systemType: 'mrt',
    lat: 25.0353,
    lon: 121.4998,
    isAirportHub: false,
    outdoorSensitive: false,
    baseSlotScores: { '06-09': 46, '09-12': 82, '12-15': 78, '15-18': 76, '18-22': 74, '22-02': 28 },
    countryAffinity: { JP: 1.14, KR: 1.00, HK: 0.98, US_EU: 1.04, TH: 1.18, VN: 1.02, SG_MY: 1.00 },
    topCountries: ['TH', 'JP', 'US_EU', 'VN', 'KR'],
    nearbySpots: ['longshan-temple', 'ximending'],
    keyRoutes: ['1 號出口出站即達艋舺龍山寺', '板南線 1 站回西門町、2 站達台北車站', '串聯剝皮寮與華西街夜市'],
    typicalReason: '泰國與日本旅客求籤祈福、體驗台灣傳統信仰文化與老艋舺美食的首選名勝',
    camKeywords: ['龍山寺', '萬華', '艋舺', '台北']
  },
  {
    id: 'st-ruifang',
    name: '台鐵瑞芳站（九份十分轉乘樞紐）',
    enName: 'TRA Ruifang Station',
    city: '新北市',
    system: '台鐵宜蘭線 / 平溪深澳支線',
    systemType: 'tra',
    lat: 25.1089,
    lon: 121.8062,
    isAirportHub: false,
    outdoorSensitive: true,
    baseSlotScores: { '06-09': 44, '09-12': 86, '12-15': 88, '15-18': 94, '18-22': 68, '22-02': 14 },
    countryAffinity: { JP: 1.16, KR: 1.18, HK: 1.04, US_EU: 1.00, TH: 1.10, VN: 0.96, SG_MY: 1.04 },
    topCountries: ['KR', 'JP', 'TH', 'HK', 'SG_MY'],
    nearbySpots: ['jiufen', 'shifen', 'pingxi'],
    keyRoutes: ['台北車站搭台鐵 45 分鐘直抵', '站前轉乘 788 / 827 / 965 公車上九份老街', '月台轉乘平溪線往猴硐與十分'],
    typicalReason: '前往九份山城與平溪十分天燈必經鐵道門戶，上午進山與傍晚點燈前後人潮湧動',
    camKeywords: ['九份', '瑞芳', '金瓜石', '新北']
  },
  {
    id: 'st-shifen-bus',
    name: '台鐵十分站 ／ 台北轉運站',
    enName: 'TRA Shifen / Taipei Bus Station',
    city: '新北市／台北市',
    system: '台鐵平溪支線 / 國道客運轉運樞紐',
    systemType: 'tra_bus',
    lat: 25.0425,
    lon: 121.7768,
    isAirportHub: false,
    outdoorSensitive: true,
    baseSlotScores: { '06-09': 48, '09-12': 84, '12-15': 90, '15-18': 86, '18-22': 58, '22-02': 24 },
    countryAffinity: { JP: 1.06, KR: 1.18, HK: 1.02, US_EU: 0.98, TH: 1.14, VN: 0.96, SG_MY: 1.04 },
    topCountries: ['KR', 'TH', 'JP', 'SG_MY', 'HK'],
    nearbySpots: ['shifen', 'pingxi', 'jiaoxi'],
    keyRoutes: ['十分老街放天燈＋十分瀑布步道', '台北轉運站搭葛瑪蘭／國光客運往宜蘭礁溪、日月潭與野柳'],
    typicalReason: '韓泰日最夯鐵道天燈打卡地，並涵蓋台北轉運站長途客運串聯北海岸與宜蘭溫泉',
    camKeywords: ['十分', '平溪', '天燈', '台北車站', '新北']
  }
];

// 北部 10 條核心移動路線
const NORTH_MOBILITY_ROUTES = [
  {
    id: 'route-tpe-a1',
    title: '桃園機場 ⇄ 台北車站（進城／離境動脈）',
    modes: ['桃園機捷直達車', '機捷普通車', '國光客運 1819'],
    durationMin: '35–55 分鐘',
    fareTwd: 'NT$135–160',
    peakSlots: ['09-12', '15-18', '22-02'],
    topCountries: ['JP', 'KR', 'HK', 'US_EU', 'TH'],
    fromLat: 25.0777,
    fromLon: 121.2328,
    toLat: 25.0478,
    toLon: 121.5170,
    insight: 'A1 台北車站提供市區預辦登機與行李託運，出境班機起飛前 2.5–3 小時外籍旅客最密集'
  },
  {
    id: 'route-tpe-a18-hsr',
    title: '桃園機場 ⇄ 高鐵桃園站 A18（直奔台中／台南／高雄）',
    modes: ['桃園機捷普通車', '台灣高鐵'],
    durationMin: '19 分鐘（轉高鐵南下 35–95 分鐘）',
    fareTwd: 'NT$35＋高鐵票',
    peakSlots: ['09-12', '12-15', '15-18'],
    topCountries: ['SG_MY', 'HK', 'JP', 'US_EU'],
    fromLat: 25.0777,
    fromLon: 121.2328,
    toLat: 25.0129,
    toLon: 121.2147,
    insight: '入境直接下中南部旅遊的星馬港澳與回訪客主力動線，亦銜接華泰名品城與 Xpark'
  },
  {
    id: 'route-a1-ximen',
    title: '台北車站 ⇄ 西門町 ⇄ 龍山寺（住宿與美食金三角）',
    modes: ['北捷板南線', '市區步行'],
    durationMin: '5–12 分鐘',
    fareTwd: 'NT$20',
    peakSlots: ['12-15', '15-18', '18-22', '22-02'],
    topCountries: ['HK', 'KR', 'TH', 'SG_MY', 'JP'],
    fromLat: 25.0478,
    fromLon: 121.5170,
    toLat: 25.0353,
    toLon: 121.4998,
    insight: '超過半數自由行旅客下榻西門與北車周邊，白天拜龍山寺、晚上回西門町大啖小吃與採買'
  },
  {
    id: 'route-taipei-jiufen',
    title: '台北車站／西門 ⇄ 瑞芳 ⇄ 九份老街（山城經典軸線）',
    modes: ['台鐵區間快車', '965 台灣好行快線', '1062 客運'],
    durationMin: '65–85 分鐘',
    fareTwd: 'NT$90–120',
    peakSlots: ['09-12', '15-18', '18-22'],
    topCountries: ['JP', 'KR', 'TH', 'HK', 'US_EU'],
    fromLat: 25.0421,
    fromLon: 121.5082,
    toLat: 25.1099,
    toLon: 121.8452,
    insight: '965 公車從捷運西門與北門直達九份免轉車，傍晚 17:00–19:30 點燈紅燈籠時段返程人潮最旺'
  },
  {
    id: 'route-ruifang-shifen',
    title: '瑞芳車站 ⇄ 猴硐貓村 ⇄ 十分天燈（平溪支線鐵道遊）',
    modes: ['台鐵平溪線區間車', '一日包車／拼車團'],
    durationMin: '30–45 分鐘',
    fareTwd: 'NT$20–80（一日券）',
    peakSlots: ['09-12', '12-15', '15-18'],
    topCountries: ['KR', 'TH', 'JP', 'SG_MY'],
    fromLat: 25.1089,
    fromLon: 121.8062,
    toLat: 25.0426,
    toLon: 121.7769,
    insight: '「野柳＋十分天燈＋九份」為韓泰星馬旅客經典北台灣一日套裝黃金三角'
  },
  {
    id: 'route-redline-tamsui',
    title: '台北車站 ⇄ 劍潭士林夜市 ⇄ 北投溫泉 ⇄ 淡水夕陽',
    modes: ['北捷淡水信義線', '新北投支線'],
    durationMin: '25–42 分鐘',
    fareTwd: 'NT$25–50',
    peakSlots: ['12-15', '15-18', '18-22'],
    topCountries: ['JP', 'KR', 'HK', 'SG_MY'],
    fromLat: 25.0478,
    fromLon: 121.5170,
    toLat: 25.1678,
    toLon: 121.4456,
    insight: '單一紅線即可串聯白天北投泡湯、傍晚淡水賞夕陽、晚間回程劍潭逛士林夜市'
  },
  {
    id: 'route-redline-101',
    title: '台北車站 ⇄ 東門永康街 ⇄ 台北101／象山夜景',
    modes: ['北捷淡水信義線'],
    durationMin: '12–18 分鐘',
    fareTwd: 'NT$20–25',
    peakSlots: ['12-15', '15-18', '18-22'],
    topCountries: ['US_EU', 'JP', 'KR', 'VN'],
    fromLat: 25.0478,
    fromLon: 121.5170,
    toLat: 25.0273,
    toLon: 121.5761,
    insight: '中午永康街吃小籠包牛肉麵與芒果冰，午後逛 101 觀景台，傍晚登象山拍台北天際線'
  },
  {
    id: 'route-greenline-raohe',
    title: '西門 ⇄ 北門大稻埕 ⇄ 中山 ⇄ 松山饒河街夜市',
    modes: ['北捷松山新店線'],
    durationMin: '18–25 分鐘',
    fareTwd: 'NT$25–30',
    peakSlots: ['15-18', '18-22'],
    topCountries: ['JP', 'US_EU', 'KR', 'HK'],
    fromLat: 25.0421,
    fromLon: 121.5082,
    toLat: 25.0509,
    toLon: 121.5776,
    insight: '綠線橫貫台北老城區至東區，串起大稻埕夕陽、中山選物與饒河胡椒餅夜市'
  },
  {
    id: 'route-keelung-yehliu',
    title: '台北車站／市府 ⇄ 野柳地質公園 ⇄ 基隆廟口夜市',
    modes: ['國光客運 1815', '基隆客運 790', '台鐵基隆線'],
    durationMin: '55–80 分鐘',
    fareTwd: 'NT$50–105',
    peakSlots: ['09-12', '12-15', '18-22'],
    topCountries: ['KR', 'JP', 'TH', 'US_EU'],
    fromLat: 25.0478,
    fromLon: 121.5170,
    toLat: 25.2064,
    toLon: 121.6905,
    insight: '韓日與郵輪旅客最愛北海岸地質奇景，返程順道停靠正濱漁港與基隆廟口品嚐海鮮小吃'
  },
  {
    id: 'route-taipei-yilan',
    title: '台北轉運站／市府 ⇄ 宜蘭礁溪溫泉 ⇄ 羅東夜市',
    modes: ['葛瑪蘭客運 1915', '首都客運 1572', '台鐵自強號'],
    durationMin: '55–75 分鐘',
    fareTwd: 'NT$104–143',
    peakSlots: ['09-12', '15-18', '18-22'],
    topCountries: ['HK', 'SG_MY', 'JP', 'US_EU'],
    fromLat: 25.0490,
    fromLon: 121.5205,
    toLat: 24.8274,
    toLon: 121.7712,
    insight: '週末與秋冬泡湯季港澳星馬二訪客最夯延伸線，穿越雪隧一小時即抵蘭陽溫泉區'
  }
];

// 12 大在台外籍旅客住宿熱區（北部 9 區 ＋ 台中/台南/高雄 3 區）
const STAY_ZONES = [
  {
    id: 'stay-ximen',
    name: '西門町商圈住宿區',
    enName: 'Ximending Stay Hub',
    city: '台北市',
    region: 'north',
    lat: 25.0425,
    lon: 121.5074,
    airportTransit: '機捷 A1 轉步行／北捷 1 站（約 45 分鐘）',
    nearestStation: '捷運西門站 (BL11 / G12)',
    priceTier: '平價商旅～設計旅店',
    topCountries: ['HK', 'KR', 'TH', 'SG_MY', 'JP'],
    baseHeat: 94,
    highlights: ['步行可達夜市與伴手禮街', '夜間營業店家與消夜密集', '韓港泰星馬自由行首選'],
    googleMapsQuery: 'Ximending Taipei hotel reviews',
    bookingQuery: 'Ximending Taipei',
    spotIds: ['ximending', 'longshan-temple'],
    keywords: ['ximen', '西門', '西门', '시먼', 'ซีเหมิน']
  },
  {
    id: 'stay-taipei-main',
    name: '台北車站／京站交通樞紐區',
    enName: 'Taipei Main Station Hub',
    city: '台北市',
    region: 'north',
    lat: 25.0478,
    lon: 121.5170,
    airportTransit: '機捷 A1 直達車終點（約 35 分鐘）',
    nearestStation: '台北車站 (A1 / BL12 / R10)',
    priceTier: '高 CP 值商旅～四星飯店',
    topCountries: ['JP', 'HK', 'KR', 'SG_MY', 'US_EU'],
    baseHeat: 91,
    highlights: ['下機捷即拖行李入住免轉車', '環島搭高鐵／台鐵／客運最便利', '離境可利用 A1 市區預辦登機'],
    googleMapsQuery: 'Taipei Main Station hotel reviews',
    bookingQuery: 'Taipei Main Station',
    spotIds: ['cks-memorial', 'huashan-1914'],
    keywords: ['taipei main station', '台北車站', '台北駅', '타이베이 메인']
  },
  {
    id: 'stay-zhongshan',
    name: '中山南西／林森日系商旅區',
    enName: 'Zhongshan & Nanxi Stay District',
    city: '台北市',
    region: 'north',
    lat: 25.0528,
    lon: 121.5225,
    airportTransit: '機捷 A1 轉北捷紅線 1 站（約 48 分鐘）',
    nearestStation: '捷運中山站 (R11 / G14)',
    priceTier: '日系精緻商旅～五星飯店',
    topCountries: ['JP', 'KR', 'HK', 'US_EU'],
    baseHeat: 88,
    highlights: ['日語友善飯店與日系連鎖密集', '百貨選物與赤峰街咖啡氛圍極佳', '步行可達寧夏夜市'],
    googleMapsQuery: 'Zhongshan District Taipei hotel reviews',
    bookingQuery: 'Zhongshan District Taipei',
    spotIds: ['ningxia-night-market'],
    keywords: ['zhongshan', '中山', '南西', '林森', '중산']
  },
  {
    id: 'stay-xinyi',
    name: '信義計畫區／台北101奢華飯店帶',
    enName: 'Xinyi & Taipei 101 Luxury Zone',
    city: '台北市',
    region: 'north',
    lat: 25.0355,
    lon: 121.5655,
    airportTransit: '機捷 A1 轉淡水信義線直達（約 55 分鐘）',
    nearestStation: '捷運台北101/世貿站 (R03) ／ 市政府站 (BL18)',
    priceTier: '國際五星奢華～商務旗艦',
    topCountries: ['US_EU', 'JP', 'SG_MY', 'KR'],
    baseHeat: 86,
    highlights: ['歐美商務與高端旅客首選', '步行直達 101 景觀房與精品百貨', '夜生活酒吧與餐酒館林立'],
    googleMapsQuery: 'Xinyi District Taipei 101 hotel reviews',
    bookingQuery: 'Xinyi District Taipei',
    spotIds: ['taipei-101', 'xiangshan'],
    keywords: ['xinyi', 'taipei 101', '信義', 'grand hyatt', 'w taipei']
  },
  {
    id: 'stay-daan-dongmen',
    name: '大安／東門永康品味旅宿區',
    enName: 'Da-an & Dongmen Boutique Stay',
    city: '台北市',
    region: 'north',
    lat: 25.0334,
    lon: 121.5350,
    airportTransit: '機捷 A1 轉淡水信義線 3 站（約 52 分鐘）',
    nearestStation: '捷運東門站 (R07 / O06) ／ 大安站',
    priceTier: '精品設計旅店～質感商旅',
    topCountries: ['JP', 'US_EU', 'KR', 'HK'],
    baseHeat: 82,
    highlights: ['緊鄰永康街美食與大安森林公園', '街道寧靜治安極佳深受日歐客喜愛', '精品咖啡與特色茶屋步行即達'],
    googleMapsQuery: 'Daan Dongmen Taipei boutique hotel reviews',
    bookingQuery: 'Daan District Taipei',
    spotIds: ['yongkang-street'],
    keywords: ['daan', 'dongmen', 'yongkang', '大安', '東門', '永康']
  },
  {
    id: 'stay-dadaocheng',
    name: '大稻埕／北門老宅設計旅店區',
    enName: 'Dadaocheng & Beimen Heritage Stay',
    city: '台北市',
    region: 'north',
    lat: 25.0535,
    lon: 121.5105,
    airportTransit: '機捷 A1 步行 6–10 分鐘（約 44 分鐘）',
    nearestStation: '捷運北門站 (G13) ／ 大橋頭站',
    priceTier: '老宅風格旅店～青旅文青宿',
    topCountries: ['JP', 'US_EU', 'HK', 'KR'],
    baseHeat: 79,
    highlights: ['步行銜接機捷 A1 與迪化街老建築', '深度文化與攝影旅人高評價聚落', '傍晚散步大稻埕碼頭極近'],
    googleMapsQuery: 'Dadaocheng Beimen Taipei hotel reviews',
    bookingQuery: 'Dadaocheng Taipei',
    spotIds: ['dadaocheng', 'ningxia-night-market'],
    keywords: ['dadaocheng', 'dihua', 'beimen', '大稻埕', '迪化街', '北門']
  },
  {
    id: 'stay-beitou',
    name: '新北投溫泉度假飯店區',
    enName: 'Beitou Hot Spring Resorts',
    city: '台北市',
    region: 'north',
    lat: 25.1371,
    lon: 121.5068,
    airportTransit: '機捷 A1 轉紅線至北投換支線（約 75 分鐘）',
    nearestStation: '捷運新北投站 (R22A)',
    priceTier: '日式溫泉旅館～五星湯屋度假',
    topCountries: ['JP', 'HK', 'SG_MY', 'US_EU'],
    baseHeat: 81,
    highlights: ['房內白磺泉私湯體驗深受港星日歡迎', '秋冬泡湯季訂房率全台名列前茅', '順遊淡水與陽明山極為便利'],
    googleMapsQuery: 'Beitou hot spring hotel Taipei reviews',
    bookingQuery: 'Beitou Taipei',
    spotIds: ['beitou', 'yangmingshan'],
    keywords: ['beitou', 'xinbeitou', 'hot spring', '北投', '溫泉', '温泉']
  },
  {
    id: 'stay-jiufen',
    name: '九份山城海景民宿區',
    enName: 'Jiufen Mountain View B&B',
    city: '新北市',
    region: 'north',
    lat: 25.1095,
    lon: 121.8442,
    airportTransit: '台北車站搭 965 客運或台鐵轉公車（約 80 分鐘）',
    nearestStation: '台鐵瑞芳站（轉公車 15 分鐘）',
    priceTier: '山海景觀民宿～茶屋旅宿',
    topCountries: ['JP', 'KR', 'TH', 'US_EU'],
    baseHeat: 84,
    highlights: ['夜宿獨享退潮後的靜謐紅燈籠山城', '清晨俯瞰基隆嶼太平洋海景', '日韓歐美深度玩家口耳相傳'],
    googleMapsQuery: 'Jiufen mountain view guesthouse reviews',
    bookingQuery: 'Jiufen New Taipei',
    spotIds: ['jiufen', 'shifen'],
    keywords: ['jiufen', '九份', '지우펀', 'จิ่วเฟิ่น']
  },
  {
    id: 'stay-taoyuan-qingpu',
    name: '桃園青埔高鐵／機場過境商旅區',
    enName: 'Taoyuan HSR & Airport Transit Stay',
    city: '桃園市',
    region: 'north',
    lat: 25.0145,
    lon: 121.2158,
    airportTransit: '桃園機場搭機捷 19 分鐘直達 A18',
    nearestStation: '高鐵桃園站 ／ 機捷 A18',
    priceTier: '機場過境飯店～親子主題飯店',
    topCountries: ['SG_MY', 'HK', 'US_EU', 'JP'],
    baseHeat: 74,
    highlights: ['早班／紅眼班機最佳過境休息點', '步行即達華泰名品城與 Xpark 水族館', '隔日直搭高鐵南下或赴機場極省時'],
    googleMapsQuery: 'Taoyuan HSR Qingpu hotel reviews',
    bookingQuery: 'Taoyuan Airport Qingpu',
    spotIds: ['taoyuan-airport'],
    keywords: ['taoyuan', 'qingpu', '桃園機場', '青埔', 'cozzi blu', 'novotel']
  },
  {
    id: 'stay-taichung-fengjia',
    name: '台中逢甲／草悟道商旅區',
    enName: 'Taichung Fengjia & Calligraphy Greenway',
    city: '台中市',
    region: 'central',
    lat: 24.1650,
    lon: 120.6540,
    airportTransit: '高鐵桃園至台中站 40 分鐘轉捷運／公車',
    nearestStation: '高鐵台中站 ／ 台中車站 ／ 捷運市政府站',
    priceTier: '設計旅店～五星商旅',
    topCountries: ['HK', 'SG_MY', 'JP', 'KR'],
    baseHeat: 83,
    highlights: ['港澳星馬中台灣行程首選落腳點', '下樓即逛逢甲夜市與文青草悟道', '前往日月潭、清境與高美濕地出發基地'],
    googleMapsQuery: 'Taichung Fengjia hotel reviews',
    bookingQuery: 'Taichung Taiwan',
    spotIds: ['fengjia-night-market', 'miyahara', 'gaomei-wetlands'],
    keywords: ['taichung', 'fengjia', '台中', '逢甲', '타이중']
  },
  {
    id: 'stay-tainan-westcentral',
    name: '台南中西區老屋民宿與星級旅宿帶',
    enName: 'Tainan West Central Heritage Stay',
    city: '台南市',
    region: 'south',
    lat: 22.9942,
    lon: 120.2008,
    airportTransit: '高鐵桃園至台南站 85 分鐘轉沙崙線',
    nearestStation: '台鐵台南站',
    priceTier: '特色老宅民宿～五星飯店',
    topCountries: ['JP', 'HK', 'SG_MY', 'US_EU'],
    baseHeat: 82,
    highlights: ['步行探索神農街、赤崁樓與國華街美食', '日本二訪客與歐美文化旅人最愛古都氛圍', '高口碑老宅改建精品旅宿密集'],
    googleMapsQuery: 'Tainan West Central District hotel reviews',
    bookingQuery: 'Tainan West Central',
    spotIds: ['shennong-guohua', 'chihkan-tower', 'anping-fort'],
    keywords: ['tainan', 'anping', '台南', '神農街', '安平', '타이난']
  },
  {
    id: 'stay-kaohsiung-pier2',
    name: '高雄鹽埕駁二／美麗島港灣飯店區',
    enName: 'Kaohsiung Pier-2 & Formosa Blvd Stay',
    city: '高雄市',
    region: 'south',
    lat: 22.6258,
    lon: 120.2920,
    airportTransit: '高雄小港機場捷運紅線 15 分鐘直達／高鐵左營 18 分鐘',
    nearestStation: '高捷美麗島站 ／ 鹽埕埔站',
    priceTier: '港灣設計旅店～五星度假飯店',
    topCountries: ['KR', 'JP', 'HK', 'SG_MY', 'VN'],
    baseHeat: 80,
    highlights: ['韓籍直飛高雄航線帶動港灣旅宿爆紅', '輕軌串聯駁二、愛河灣與六合瑞豐夜市', '前往墾丁與旗津的南台灣基地'],
    googleMapsQuery: 'Kaohsiung Pier 2 Formosa Boulevard hotel reviews',
    bookingQuery: 'Kaohsiung Taiwan',
    spotIds: ['pier-2', 'liuhe-night-market', 'cijin', 'lotus-pond'],
    keywords: ['kaohsiung', 'pier-2', '高雄', '駁二', '美麗島', '가오슝']
  }
];

// 12 大外國人在台飲食熱點（北部 9 處 ＋ 中南 3 處）
const FOOD_HOTSPOTS = [
  {
    id: 'food-yongkang',
    name: '永康街 × 小籠包與芒果冰',
    enName: 'Yongkang St. & Din Tai Fung',
    city: '台北市',
    region: 'north',
    category: '經典台菜與冰品',
    lat: 25.0332,
    lon: 121.5295,
    nearestStation: '捷運東門站 5 號出口（步行 2 分鐘）',
    peakHours: '11:30–14:30 / 17:30–20:30',
    topCountries: ['JP', 'KR', 'US_EU', 'HK'],
    mustEats: ['小籠包', '紅燒牛肉麵', '鮮芒果雪花冰', '天津蔥抓餅'],
    baseHeat: 93,
    googleMapsQuery: 'Yongkang Street Taipei food reviews',
    spotIds: ['yongkang-street'],
    keywords: ['yongkang', 'din tai fung', 'xiaolongbao', 'mango ice', '永康街', '鼎泰豐', '小籠包', '芒果冰', '융캉제']
  },
  {
    id: 'food-raohe',
    name: '饒河街觀光夜市 × 胡椒餅與藥燉排骨',
    enName: 'Raohe Street Night Market',
    city: '台北市',
    region: 'north',
    category: '米其林必比登夜市',
    lat: 25.0509,
    lon: 121.5776,
    nearestStation: '捷運松山站 5 號出口（步行 1 分鐘）',
    peakHours: '18:00–22:30',
    topCountries: ['US_EU', 'JP', 'KR', 'SG_MY'],
    mustEats: ['福州世祖胡椒餅', '藥燉排骨', '臭豆腐', '蚵仔麵線'],
    baseHeat: 94,
    googleMapsQuery: 'Raohe Street Night Market Taipei food reviews',
    spotIds: ['raohe-night-market'],
    keywords: ['raohe', 'pepper bun', '饒河', '胡椒餅', '라오허']
  },
  {
    id: 'food-ningxia',
    name: '寧夏夜市 × 古早味小吃與必比登集中地',
    enName: 'Ningxia Night Market',
    city: '台北市',
    region: 'north',
    category: '老城傳統夜市',
    lat: 25.0559,
    lon: 121.5153,
    nearestStation: '捷運雙連站 1 號出口 ／ 中山站（步行 8 分鐘）',
    peakHours: '18:00–22:30',
    topCountries: ['JP', 'HK', 'KR', 'US_EU'],
    mustEats: ['蛋黃芋餅', '蚵仔煎', '雞肉飯', '手工豆花'],
    baseHeat: 90,
    googleMapsQuery: 'Ningxia Night Market Taipei food reviews',
    spotIds: ['ningxia-night-market'],
    keywords: ['ningxia', '寧夏夜市', '蚵仔煎', '芋餅', '닝샤']
  },
  {
    id: 'food-shilin',
    name: '士林夜市 × 豪大雞排與經典夜市小吃',
    enName: 'Shilin Night Market',
    city: '台北市',
    region: 'north',
    category: '大型觀光夜市',
    lat: 25.0880,
    lon: 121.5241,
    nearestStation: '捷運劍潭站 1 號出口（步行 4 分鐘）',
    peakHours: '18:00–23:00',
    topCountries: ['SG_MY', 'KR', 'TH', 'HK', 'JP'],
    mustEats: ['豪大雞排', '大腸包小腸', '生煎包', '黑糖珍珠鮮奶'],
    baseHeat: 89,
    googleMapsQuery: 'Shilin Night Market Taipei food reviews',
    spotIds: ['shilin-night-market'],
    keywords: ['shilin', '士林夜市', '雞排', '스린']
  },
  {
    id: 'food-ximen-food',
    name: '西門町美食巷 × 麵線、牛肉麵與手搖飲',
    enName: 'Ximending Street Eats & Boba',
    city: '台北市',
    region: 'north',
    category: '商圈小吃與消夜',
    lat: 25.0432,
    lon: 121.5078,
    nearestStation: '捷運西門站 6 號出口（步行 2 分鐘）',
    peakHours: '12:00–14:30 / 18:00–23:30',
    topCountries: ['HK', 'KR', 'TH', 'SG_MY'],
    mustEats: ['阿宗麵線', '24小時牛肉麵', '老天祿滷味', '黑糖珍奶與麻辣鍋'],
    baseHeat: 91,
    googleMapsQuery: 'Ximending Taipei street food reviews',
    spotIds: ['ximending'],
    keywords: ['ay-chung', 'ximen', '阿宗麵線', '西門町', '滷味', '珍奶', '시먼']
  },
  {
    id: 'food-dadaocheng-food',
    name: '大稻埕慈聖宮／迪化街 × 廟口台菜與老茶屋',
    enName: 'Dadaocheng Cisheng Temple Eats',
    city: '台北市',
    region: 'north',
    category: '廟口古早味與茶館',
    lat: 25.0604,
    lon: 121.5110,
    nearestStation: '捷運大橋頭站 ／ 北門站',
    peakHours: '10:30–14:30 / 16:30–19:30',
    topCountries: ['JP', 'US_EU', 'KR', 'HK'],
    mustEats: ['排骨湯', '炸紅燒肉', '吻仔魚炒飯', '台灣烏龍茶與杏仁茶'],
    baseHeat: 85,
    googleMapsQuery: 'Dadaocheng Cisheng Temple food Taipei reviews',
    spotIds: ['dadaocheng'],
    keywords: ['dadaocheng', 'dihua', 'cisheng', '大稻埕', '慈聖宮', '迪化街', '烏龍茶']
  },
  {
    id: 'food-zhongshan-cafe',
    name: '中山南西赤峰街 × 精品咖啡、早午餐與伴手禮',
    enName: 'Zhongshan & Chifeng Cafe Strip',
    city: '台北市',
    region: 'north',
    category: '咖啡甜點與特色餐酒',
    lat: 25.0545,
    lon: 121.5198,
    nearestStation: '捷運中山站 4 號出口（步行 3 分鐘）',
    peakHours: '11:30–17:30 / 18:30–21:00',
    topCountries: ['JP', 'KR', 'HK', 'SG_MY'],
    mustEats: ['精品手沖咖啡', '鳳梨酥與牛軋餅', '日式拉麵', '台味創意甜點'],
    baseHeat: 84,
    googleMapsQuery: 'Zhongshan Chifeng Street Taipei cafe food reviews',
    spotIds: ['ningxia-night-market'],
    keywords: ['zhongshan', 'chifeng', 'cafe', 'coffee', '中山', '赤峰街', '咖啡', '鳳梨酥']
  },
  {
    id: 'food-fuhang-breakfast',
    name: '華山市場／中正區 × 阜杭豆漿台式早餐',
    enName: 'Fuhang Soy Milk & Taipei Breakfast',
    city: '台北市',
    region: 'north',
    category: '台式經典早餐',
    lat: 25.0442,
    lon: 121.5248,
    nearestStation: '捷運善導寺站 5 號出口（直通大樓）',
    peakHours: '06:30–10:30',
    topCountries: ['JP', 'KR', 'US_EU', 'HK'],
    mustEats: ['厚燒餅夾蛋油條', '鹹豆漿', '蛋餅', '飯糰'],
    baseHeat: 88,
    googleMapsQuery: 'Fuhang Soy Milk Taipei reviews',
    spotIds: ['huashan-1914'],
    keywords: ['fuhang', 'soy milk', 'breakfast', '阜杭豆漿', '鹹豆漿', '蛋餅', '朝ごはん', '豆漿']
  },
  {
    id: 'food-keelung-miaokou',
    name: '基隆廟口夜市 × 鼎邊趖、營養三明治與海鮮',
    enName: 'Keelung Miaokou Night Market',
    city: '基隆市',
    region: 'north',
    category: '港都美食夜市',
    lat: 25.1283,
    lon: 121.7436,
    nearestStation: '台鐵基隆站（步行 8 分鐘）',
    peakHours: '17:30–22:00',
    topCountries: ['JP', 'US_EU', 'KR', 'HK'],
    mustEats: ['營養三明治', '泡泡冰', '天婦羅', '奶油螃蟹與鼎邊趖'],
    baseHeat: 82,
    googleMapsQuery: 'Keelung Miaokou Night Market food reviews',
    spotIds: ['keelung-miaokou'],
    keywords: ['keelung', 'miaokou', '基隆廟口', '營養三明治', '鼎邊趖']
  },
  {
    id: 'food-fengjia',
    name: '台中逢甲夜市 × 創意小吃與珍奶發源地',
    enName: 'Taichung Fengjia Night Market',
    city: '台中市',
    region: 'central',
    category: '中部最大創意夜市',
    lat: 24.1795,
    lon: 120.6462,
    nearestStation: '台中逢甲大學商圈',
    peakHours: '18:00–23:00',
    topCountries: ['HK', 'SG_MY', 'KR', 'JP'],
    mustEats: ['明倫蛋餅', '官芝霖大腸包小腸', '地瓜球', '日船章魚小丸子'],
    baseHeat: 87,
    googleMapsQuery: 'Fengjia Night Market Taichung food reviews',
    spotIds: ['fengjia-night-market'],
    keywords: ['fengjia', '逢甲', '地瓜球', '펑자']
  },
  {
    id: 'food-tainan-guohua',
    name: '台南國華街／保安路 × 溫體牛肉湯與古早味',
    enName: 'Tainan Guohua & Baoan St. Eats',
    city: '台南市',
    region: 'south',
    category: '府城小吃一級戰區',
    lat: 22.9922,
    lon: 120.1972,
    nearestStation: '台鐵台南站轉公車／步行',
    peakHours: '09:00–14:30 / 17:30–21:00',
    topCountries: ['JP', 'HK', 'SG_MY', 'US_EU'],
    mustEats: ['溫體牛肉湯', '富盛號碗粿', '小卷米粉', '虱目魚粥與豆花'],
    baseHeat: 89,
    googleMapsQuery: 'Guohua Street Tainan food reviews',
    spotIds: ['shennong-guohua', 'chihkan-tower'],
    keywords: ['guohua', 'tainan food', 'beef soup', '國華街', '牛肉湯', '虱目魚', '碗粿', '台南美食']
  },
  {
    id: 'food-kaohsiung-ruifeng',
    name: '高雄六合／瑞豐夜市 × 海鮮熱炒與木瓜牛奶',
    enName: 'Kaohsiung Liuhe & Ruifeng Night Markets',
    city: '高雄市',
    region: 'south',
    category: '南台灣人氣夜市',
    lat: 22.6480,
    lon: 120.2995,
    nearestStation: '高捷美麗島站 ／ 巨蛋站',
    peakHours: '18:00–23:00',
    topCountries: ['KR', 'JP', 'HK', 'VN', 'SG_MY'],
    mustEats: ['鄭老牌木瓜牛奶', '炭烤海鮮', '天使雞排', '鹹水雞與蚵仔包'],
    baseHeat: 84,
    googleMapsQuery: 'Liuhe Ruifeng Night Market Kaohsiung food reviews',
    spotIds: ['liuhe-night-market', 'pier-2'],
    keywords: ['liuhe', 'ruifeng', '六合夜市', '瑞豐夜市', '木瓜牛奶', '류허']
  }
];

// ============================================================================
// 四、真實外部即時資料抓取器（天氣 / 航班 / Google Suggest / 維基瀏覽量）
// ============================================================================

const upstreamCache = {
  weather: { data: null, expireAt: 0, inFlight: null },
  flights: { data: null, expireAt: 0, inFlight: null },
  suggest: { data: null, expireAt: 0, inFlight: null },
  wiki: { data: null, expireAt: 0, inFlight: null },
  holidays: { data: null, expireAt: 0, inFlight: null },
  fx: { data: null, expireAt: 0, inFlight: null },
  expatBriefings: { data: null, expireAt: 0, inFlight: null },
  expatLifePulse: { data: null, expireAt: 0, inFlight: null }
};

const WEATHER_TTL_MS = 10 * 60 * 1000;   // 氣象 10 分鐘
const FLIGHTS_TTL_MS = 3 * 60 * 1000;    // 航班 3 分鐘
const SEARCH_TTL_MS = 60 * 60 * 1000;    // Google Suggest & 維基 60 分鐘
const HOLIDAYS_TTL_MS = 6 * 60 * 60 * 1000; // 客源國連假 6 小時
const FX_TTL_MS = 60 * 60 * 1000;        // 即時匯率 60 分鐘
const EXPAT_TTL_MS = 30 * 60 * 1000;     // 在台外籍活動與熱議 30 分鐘

function mapWmoWeatherCode(code) {
  const c = Number(code);
  if (c === 0) return '晴朗無雲';
  if (c === 1) return '晴時多雲';
  if (c === 2) return '多雲舒適';
  if (c === 3) return '陰天涼爽';
  if (c === 45 || c === 48) return '局部霧氣';
  if (c >= 51 && c <= 55) return '細雨綿綿';
  if (c === 56 || c === 57) return '濕冷毛毛雨';
  if (c === 61) return '小雨微濕';
  if (c === 63) return '中雨有感';
  if (c === 65) return '明顯大雨';
  if (c >= 80 && c <= 82) return '短暫陣雨';
  if (c >= 95) return '雷陣雨警戒';
  return '多雲時晴';
}

function buildIndoorShiftHint(tempC, rainProb, isRainy, taiwanHour = null) {
  const isLateNight = Number.isFinite(Number(taiwanHour)) && (Number(taiwanHour) >= 23 || Number(taiwanHour) < 6);
  if (isLateNight) {
    if (isRainy) {
      return '深夜台北有雨且軌道陸續收班，外籍夜貓客集中於西門 24H 賣場／旅宿，往返桃園機場請搭 24H 國光 1819 或計程車';
    }
    if (Number.isFinite(tempC) && tempC <= 18) {
      return '深夜台北微涼乾爽無雨，適合西門 24H 商圈消夜或餐酒館續攤（清晨 06:00 軌道復駛後戶外景點陸續迎客）';
    }
    return '深夜台北天氣穩定無雨，人潮集中於西門／信義夜間商圈與機場 24H 紅眼客運接駁';
  }
  if (isRainy) {
    return '台北降雨機率偏高，外籍旅客傾向轉往台北101觀景商場、中山誠品、華山文創、國立故宮與西門商圈等室內動線，九份／淡水人流略受影響';
  }
  const hNum = Number.isFinite(Number(taiwanHour)) ? Number(taiwanHour) : 12;
  const isCloudy = Number.isFinite(Number(rainProb)) ? false : false;
  const skyDesc = Number.isFinite(Number(tempC)) && tempC <= 18 ? '涼爽舒適' : '天氣穩定舒適';
  if (hNum >= 6 && hNum < 10) {
    return `台北清晨${skyDesc}無雨，外籍旅客正陸續走出飯店體驗傳統早餐（阜杭豆漿／永和豆漿）並搭機捷／北捷出發前往故宮、九份或淡水`;
  }
  if (Number.isFinite(tempC) && tempC >= 32) {
    return '台北體感偏熱，午後室內商場、冰品（永康街芒果冰）與咖啡館人潮顯著增加，戶外行程集中於傍晚夕照與夜市時段';
  }
  if (hNum >= 17 && hNum < 23) {
    return Number.isFinite(tempC) && tempC <= 18
      ? '台北傍晚微涼無雨，極適合北投溫泉泡湯、饒河／寧夏／士林夜市熱食與九份點燈夜景散策'
      : '台北夜間乾爽宜人，外籍旅客高度集中於饒河／士林／寧夏夜市、西門町與台北 101 夜景商圈';
  }
  if (Number.isFinite(tempC) && tempC <= 17) {
    return '台北日間微涼無雨，北投溫泉泡湯、大稻埕老街漫步與九份／淡水山城出行意願高';
  }
  return '台北日間乾爽舒適無雨，戶外山城（九份／淡水／象山）與市區文化散策出行意願高';
}

const TAIWAN_WEATHER_REGIONS = [
  { id: 'north', regionName: '北部', city: '台北', lat: 25.0478, lon: 121.5170, spotsHint: '台北101／西門町／九份／淡水' },
  { id: 'central', regionName: '中部', city: '台中', lat: 24.1477, lon: 120.6736, spotsHint: '逢甲夜市／宮原眼科／日月潭' },
  { id: 'south', regionName: '南部', city: '高雄／台南', lat: 22.6273, lon: 120.3014, spotsHint: '駁二／蓮池潭／台南安平／旗津' },
  { id: 'east', regionName: '東部', city: '花蓮', lat: 23.9872, lon: 121.6015, spotsHint: '七星潭／東大門夜市／花東縱谷' },
  { id: 'kenting', regionName: '南國恆春', city: '墾丁', lat: 21.9454, lon: 120.7989, spotsHint: '墾丁大街／南灣／恆春古城／潛水' },
  { id: 'islands', regionName: '離島海灣', city: '澎湖', lat: 23.5712, lon: 119.5793, spotsHint: '馬公老街／澎湖花火／七美跳島' }
];

function parseHmToMins(hm) {
  const m = String(hm || '').match(/^(\d{1,2}):(\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function toFiniteNumOrNull(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function mapWmoWeatherIcon(code, taiwanHour = null, sunriseHm = '', sunsetHm = '', nowMins = null) {
  const c = toFiniteNumOrNull(code);
  if (c === null) return '🌤️';
  // 僅當有明確傳入當前小時或分鐘（即時天氣）才判斷夜間月亮；多日預報省略 taiwanHour 時固定顯示白天圖示
  const hrNum = toFiniteNumOrNull(taiwanHour);
  let isNight = hrNum !== null && (hrNum >= 18 || hrNum < 6);
  const srM = parseHmToMins(sunriseHm);
  const ssM = parseHmToMins(sunsetHm);
  const nowM = toFiniteNumOrNull(nowMins);
  if (srM !== null && ssM !== null && nowM !== null) {
    isNight = nowM < srM || nowM >= ssM;
  }
  if (c === 0) return isNight ? '🌙' : '☀️';
  if (c === 1 || c === 2) return isNight ? '🌙' : '⛅';
  if (c === 3 || c === 45 || c === 48) return '☁️';
  if (c >= 51 && c <= 67) return '🌧️';
  if (c >= 80 && c <= 82) return '🌦️';
  if (c >= 95) return '⛈️';
  return isNight ? '🌙' : '🌤️';
}

function classifyUsAqi(aqi) {
  const n = toFiniteNumOrNull(aqi);
  if (n === null) return { level: 'unknown', label: '待測' };
  if (n <= 50) return { level: 'good', label: '良好' };
  if (n <= 100) return { level: 'moderate', label: '普通' };
  if (n <= 150) return { level: 'sensitive', label: '敏感族群注意' };
  if (n <= 200) return { level: 'unhealthy', label: '對所有族群不健康' };
  if (n <= 300) return { level: 'very-unhealthy', label: '非常不健康' };
  return { level: 'hazardous', label: '危害等級' };
}

function formatHmFromIsoLocal(raw) {
  const m = String(raw || '').match(/T(\d{2}:\d{2})/);
  return m ? m[1] : '';
}

async function fetchTaipeiWeather(opts = {}) {
  const force = Boolean(opts.force);
  const now = Date.now();
  if (!force && upstreamCache.weather.data && now < upstreamCache.weather.expireAt) {
    return upstreamCache.weather.data;
  }
  if (upstreamCache.weather.inFlight) return upstreamCache.weather.inFlight;

  const task = (async () => {
    try {
      // 單次平行向 Open-Meteo 抓取北／中／南／東 4 大區即時氣象（含體感、日出日落與 3 日預報）＋ 4 大區即時 AQI / PM2.5 / UV（零金鑰）
      const lats = TAIWAN_WEATHER_REGIONS.map((r) => r.lat).join(',');
      const lons = TAIWAN_WEATHER_REGIONS.map((r) => r.lon).join(',');
      const forecastUrl =
        `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lons}` +
        `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code` +
        `&hourly=precipitation_probability` +
        `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset,uv_index_max` +
        `&forecast_days=3&timezone=Asia%2FTaipei`;
      const aqiUrl =
        `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lats}&longitude=${lons}` +
        `&current=us_aqi,pm2_5,pm10,uv_index&timezone=Asia%2FTaipei`;

      const [res, aqiSettled] = await Promise.all([
        safeFetch(forecastUrl, {
          timeoutMs: 7000,
          headers: { Accept: 'application/json' },
          isDisallowedRedirectHost: opts.isDisallowedRedirectHost
        }),
        safeFetch(aqiUrl, {
          timeoutMs: 6500,
          headers: { Accept: 'application/json' },
          isDisallowedRedirectHost: opts.isDisallowedRedirectHost
        }).catch(() => null)
      ]);
      if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
      const rawJson = res.json();
      const arr = Array.isArray(rawJson) ? rawJson : [rawJson];

      let aqiArr = [];
      if (aqiSettled && aqiSettled.ok) {
        try {
          const aqJson = aqiSettled.json();
          aqiArr = Array.isArray(aqJson) ? aqJson : [aqJson];
        } catch (_) {}
      }

      const { taiwanHour, isoDateHour } = getTaiwanClock();
      const dayLabels = ['今日', '明日', '後日'];
      const parseCity = (json, aqiJson, meta) => {
        const tempRaw = toFiniteNumOrNull(json?.current?.temperature_2m);
        const appRaw = toFiniteNumOrNull(json?.current?.apparent_temperature);
        const humRaw = toFiniteNumOrNull(json?.current?.relative_humidity_2m);
        const codeRaw = toFiniteNumOrNull(json?.current?.weather_code);
        const tempC = tempRaw !== null ? Math.round(tempRaw * 10) / 10 : null;
        const apparentTempC = appRaw !== null ? Math.round(appRaw * 10) / 10 : tempC;
        const humidity = humRaw !== null ? Math.round(humRaw) : null;
        const weatherCode = codeRaw !== null ? codeRaw : null;

        let rainProb = null;
        const times = Array.isArray(json?.hourly?.time) ? json.hourly.time : [];
        const probs = Array.isArray(json?.hourly?.precipitation_probability) ? json.hourly.precipitation_probability : [];
        const exactIdx = times.indexOf(isoDateHour);
        const chosenProb = toFiniteNumOrNull(exactIdx >= 0 ? probs[exactIdx] : probs[taiwanHour]);
        if (chosenProb !== null) {
          rainProb = clamp(Math.round(chosenProb), 0, 100);
        }
        const dailySunrise = Array.isArray(json?.daily?.sunrise) ? json.daily.sunrise : [];
        const dailySunset = Array.isArray(json?.daily?.sunset) ? json.daily.sunset : [];
        const dailyUvMax = Array.isArray(json?.daily?.uv_index_max) ? json.daily.uv_index_max : [];
        const todaySunriseHm = formatHmFromIsoLocal(dailySunrise[0]);
        const todaySunsetHm = formatHmFromIsoLocal(dailySunset[0]);
        const twNow = new Date(Date.now() + 8 * 3600 * 1000);
        const nowTwMins = twNow.getUTCHours() * 60 + twNow.getUTCMinutes();
        const conditionLabel = weatherCode !== null ? mapWmoWeatherCode(weatherCode) : '多雲時晴';
        const icon = weatherCode !== null ? mapWmoWeatherIcon(weatherCode, taiwanHour, todaySunriseHm, todaySunsetHm, nowTwMins) : (taiwanHour >= 18 || taiwanHour < 6 ? '🌙' : '🌤️');
        const isRainy = (weatherCode !== null && weatherCode >= 51) || (rainProb !== null && rainProb >= 55);

        const dailyTimes = Array.isArray(json?.daily?.time) ? json.daily.time : [];
        const dailyCodes = Array.isArray(json?.daily?.weather_code) ? json.daily.weather_code : [];
        const dailyMax = Array.isArray(json?.daily?.temperature_2m_max) ? json.daily.temperature_2m_max : [];
        const dailyMin = Array.isArray(json?.daily?.temperature_2m_min) ? json.daily.temperature_2m_min : [];
        const dailyRain = Array.isArray(json?.daily?.precipitation_probability_max) ? json.daily.precipitation_probability_max : [];

        const forecast3d = dailyTimes.slice(0, 3).map((d, di) => {
          const dc = toFiniteNumOrNull(dailyCodes[di]);
          const dMax = toFiniteNumOrNull(dailyMax[di]);
          const dMin = toFiniteNumOrNull(dailyMin[di]);
          const dRain = toFiniteNumOrNull(dailyRain[di]);
          return {
            date: String(d || '').slice(5),
            label: dayLabels[di] || String(d || '').slice(5),
            icon: dc !== null ? mapWmoWeatherIcon(dc) : '🌤️',
            conditionLabel: dc !== null ? mapWmoWeatherCode(dc) : '多雲',
            maxC: dMax !== null ? Math.round(dMax) : null,
            minC: dMin !== null ? Math.round(dMin) : null,
            rainProbMax: dRain !== null ? clamp(Math.round(dRain), 0, 100) : null
          };
        });

        const usAqiRaw = toFiniteNumOrNull(aqiJson?.current?.us_aqi);
        const pm25Raw = toFiniteNumOrNull(aqiJson?.current?.pm2_5);
        const pm10Raw = toFiniteNumOrNull(aqiJson?.current?.pm10);
        const uvCurRaw = toFiniteNumOrNull(aqiJson?.current?.uv_index);
        const uvMaxRaw = toFiniteNumOrNull(dailyUvMax[0]);
        const usAqi = usAqiRaw !== null ? Math.round(usAqiRaw) : null;
        const aqiMeta = classifyUsAqi(usAqi);

        return {
          id: meta.id,
          regionName: meta.regionName,
          city: meta.city,
          spotsHint: meta.spotsHint,
          tempC,
          apparentTempC,
          humidity,
          rainProb,
          weatherCode,
          icon,
          conditionLabel,
          isRainy,
          usAqi,
          aqiLevel: aqiMeta.level,
          aqiLabel: aqiMeta.label,
          pm25: pm25Raw !== null ? Math.round(pm25Raw * 10) / 10 : null,
          pm10: pm10Raw !== null ? Math.round(pm10Raw * 10) / 10 : null,
          uvIndex: uvCurRaw !== null ? Math.round(uvCurRaw * 10) / 10 : null,
          uvMax: uvMaxRaw !== null ? Math.round(uvMaxRaw * 10) / 10 : null,
          sunrise: formatHmFromIsoLocal(dailySunrise[0]),
          sunset: formatHmFromIsoLocal(dailySunset[0]),
          forecast3d
        };
      };

      const regionalWeather = TAIWAN_WEATHER_REGIONS.map((meta, idx) =>
        parseCity(arr[idx] || arr[0], aqiArr[idx] || aqiArr[0] || null, meta)
      );
      const north = regionalWeather[0];
      const indoorShiftHint = buildIndoorShiftHint(north.tempC, north.rainProb, north.isRainy, taiwanHour);

      const result = {
        ok: true,
        tempC: north.tempC,
        apparentTempC: north.apparentTempC,
        humidity: north.humidity,
        rainProb: north.rainProb,
        weatherCode: north.weatherCode,
        icon: north.icon,
        conditionLabel: north.conditionLabel,
        isRainy: north.isRainy,
        usAqi: north.usAqi,
        aqiLevel: north.aqiLevel,
        aqiLabel: north.aqiLabel,
        pm25: north.pm25,
        sunrise: north.sunrise,
        sunset: north.sunset,
        indoorShiftHint,
        regionalWeather
      };
      upstreamCache.weather.data = result;
      upstreamCache.weather.expireAt = Date.now() + WEATHER_TTL_MS;
      return result;
    } catch (err) {
      if (upstreamCache.weather.data) {
        return { ...upstreamCache.weather.data, stale: true };
      }
      return {
        ok: false,
        tempC: null,
        rainProb: null,
        weatherCode: null,
        conditionLabel: '氣象暫無法取得',
        isRainy: false,
        indoorShiftHint: '即時氣象暫時無法連線，建議同時參考室內商場與戶外景點實拍狀況',
        regionalWeather: [],
        error: err ? err.message : '氣象抓取失敗'
      };
    }
  })().finally(() => {
    upstreamCache.weather.inFlight = null;
  });

  upstreamCache.weather.inFlight = task;
  return task;
}

function summarizeTopCountries(flightList, maxItems = 4) {
  const counts = new Map();
  for (const f of flightList) {
    const code = f.countryCode || 'OTHER';
    if (code === 'OTHER') continue;
    const prev = counts.get(code) || {
      code,
      name: f.countryName || (COUNTRY_META[code]?.name || code),
      flag: f.flag || (COUNTRY_META[code]?.flag || '🌐'),
      flights: 0
    };
    prev.flights += 1;
    counts.set(code, prev);
  }
  return Array.from(counts.values())
    .sort((a, b) => b.flights - a.flights)
    .slice(0, maxItems);
}

// 台灣主要軌道運輸真實營運時段判斷（UTC+8，避免深夜停駛時誤報機捷／北捷／高鐵／台鐵高峰）
function getTaiwanTransitOps(ms = Date.now()) {
  const tw = new Date(ms + 8 * 3600 * 1000);
  const mins = tw.getUTCHours() * 60 + tw.getUTCMinutes();
  const airportMrtOpen = mins >= (5 * 60 + 55) && mins <= (23 * 60 + 35); // 桃園機捷 A12/A13 往返約 05:55–23:35（A1 首班直達 05:30）
  const inTownCheckInOpen = mins >= (6 * 60) && mins <= (21 * 60 + 30);  // A1 市區預辦登機 06:00–21:30
  const taipeiMrtOpen = mins >= (6 * 60) || mins <= 35;                  // 台北捷運約 06:00–00:35
  const thsrOpen = mins >= (6 * 60 + 49) && mins <= (22 * 60 + 35);      // 台灣高鐵桃園站南下首末班約 06:49–22:35（北上末班至 23:35）
  const traOpen = mins >= (5 * 60 + 30) && mins <= (23 * 60 + 45);       // 台鐵宜蘭線／平溪線約 05:30–23:45
  const khhMrtOpen = mins >= (5 * 60 + 55) || mins <= 15;                // 高雄捷運約 05:55–00:15
  const khhAirportCurfew = mins < (6 * 60 + 30);                         // 小港機場國際線深夜宵禁 00:00–06:30
  return {
    mins,
    airportMrtOpen,
    inTownCheckInOpen,
    taipeiMrtOpen,
    thsrOpen,
    traOpen,
    khhMrtOpen,
    khhAirportCurfew
  };
}

function buildAirportTransitSurge(inboundList, outboundList, nowMs = Date.now()) {
  const ops = getTaiwanTransitOps(nowMs);
  // 僅以「過去 30 分鐘～未來 120 分鐘」內實際起降之班次評估當下聯外接駁強度，避免把 5 小時後的清晨早班機誤算成此刻高峰
  const isImmediate = (f) => {
    const ms = Number(f.effectiveMs);
    if (Number.isFinite(ms)) {
      const dm = (ms - nowMs) / 60000;
      return dm >= -30 && dm <= 120;
    }
    return Number.isFinite(Number(f.etaMin)) ? Number(f.etaMin) <= 120 : true;
  };

  const tpeInAll = inboundList.filter((f) => f.destIata === 'TPE');
  const tpeOutAll = outboundList.filter((f) => f.originIata === 'TPE');
  const tpeIn = tpeInAll.filter(isImmediate);
  const tpeOut = tpeOutAll.filter(isImmediate);
  const tsaIn = inboundList.filter((f) => f.destIata === 'TSA' && isImmediate(f));
  const khhInAll = inboundList.filter((f) => f.destIata === 'KHH');
  const khhOutAll = outboundList.filter((f) => f.originIata === 'KHH');
  const khhIn = khhInAll.filter(isImmediate);
  const khhOut = khhOutAll.filter(isImmediate);
  const rmqIn = inboundList.filter((f) => f.destIata === 'RMQ' && isImmediate(f));
  const rmqOut = outboundList.filter((f) => f.originIata === 'RMQ' && isImmediate(f));

  const inSoon = tpeIn.filter((f) => Number(f.etaMin ?? 60) <= 65);
  const inCountries = summarizeTopCountries(inSoon.length >= 2 ? inSoon : (tpeIn.length > 0 ? tpeIn : tpeInAll), 4);
  const bothCountries = summarizeTopCountries(tpeIn.length + tpeOut.length > 0 ? [...tpeIn, ...tpeOut] : [...tpeInAll, ...tpeOutAll], 4);
  const southTransitPool = tpeIn.filter((f) => ['HK', 'MO', 'SG', 'MY', 'US', 'CA', 'AU', 'VN', 'TH', 'JP', 'KR'].includes(f.countryCode));
  const southCountries = summarizeTopCountries(southTransitPool.length > 0 ? southTransitPool : tpeIn, 4);
  const khhRmqCountries = summarizeTopCountries(
    khhIn.length + khhOut.length + rmqIn.length + rmqOut.length > 0
      ? [...khhIn, ...khhOut, ...rmqIn, ...rmqOut]
      : [...khhInAll, ...khhOutAll],
    4
  );

  const fmtCountryNames = (arr) => (arr.length > 0 ? arr.map((c) => c.name).slice(0, 3).join('、') : '多國國際');
  const tsaSuffix = tsaIn.length > 0 ? `（另有 ${tsaIn.length} 班國際線進場松山 TSA）` : '';

  // ① 桃園機場聯外接駁（區分日間機捷營運 vs 深夜 23:35–05:55 機捷停駛改由 24H 國光 1819／計程車接駁）
  let a12Card;
  if (!ops.airportMrtOpen) {
    const nightBusLevel = tpeIn.length >= 8 ? 'medium' : 'low';
    const nightBusLabel = tpeIn.length >= 8 ? '深夜客運／專車較多' : (tpeIn.length >= 2 ? '機捷已收班‧客運接駁' : '機捷已收班‧平緩');
    a12Card = {
      hubId: 'a12_a13',
      hubName: '桃園機場 24H 客運（國光 1819）＆ 計程車區',
      direction: '機捷已收班（05:57 首班）',
      window: '深夜紅眼波段（近 2 小時）',
      surgeLevel: nightBusLevel,
      surgeLabel: nightBusLabel,
      isNightClosed: true,
      topCountries: inCountries,
      detail:
        tpeIn.length > 0
          ? `🌙 桃園機捷已收班（末班 23:35／首班 05:57）。近 2 小時桃園有 ${tpeIn.length} 班紅眼客機（${fmtCountryNames(inCountries)}）落地，出關旅客全數改搭 24H 國光客運 1819、排班計程車或預約專車進城。`
          : '🌙 桃園機捷目前已收班（首班 05:57），且近 2 小時桃園無密集紅眼進場班機，24H 客運與計程車排班區順暢。'
    };
  } else {
    const a12Level = tpeIn.length >= 9 ? 'high' : tpeIn.length >= 4 ? 'medium' : 'low';
    const a12Label = a12Level === 'high' ? '入境湧入高峰' : a12Level === 'medium' ? '入境穩定接駁' : '入境人流平緩';
    a12Card = {
      hubId: 'a12_a13',
      hubName: '桃園機場 A12/A13 機捷站 & 客運月台',
      direction: '入境往市區',
      window: '未來 40–90 分鐘',
      surgeLevel: a12Level,
      surgeLabel: a12Label,
      isNightClosed: false,
      topCountries: inCountries,
      detail:
        tpeIn.length > 0
          ? `依近 2 小時 ${tpeIn.length} 班桃園進場國際客機推算：${fmtCountryNames(inCountries)}旅客通關後將陸續搭乘機捷直達車與 1819 客運進城${tsaSuffix}`
          : '目前近 2 小時進場桃園之國際客機較少，機捷月台與客運候車順暢'
    };
  }

  // ② 機捷 A1 台北車站（區分機捷停駛、21:30 後預辦登機打烊、與正常日間營運）
  let a1Card;
  const a1Total = tpeIn.length + tpeOut.length;
  if (!ops.airportMrtOpen) {
    a1Card = {
      hubId: 'a1_taipei',
      hubName: '台北車站（機捷 A1 已收班 ‧ 1819 東三門）',
      direction: '機捷停駛中',
      window: '05:55 首班復駛（預辦 06:00）',
      surgeLevel: 'low',
      surgeLabel: '🌙 機捷＆預辦已收班',
      isNightClosed: true,
      topCountries: bothCountries,
      detail: `🌙 機捷 A1 月台（23:35 收班）、北捷（00:35 收班）與市區預辦登機（21:30 打烊）皆已停止服務；近 2 小時桃園紅眼進出（入 ${tpeIn.length}／出 ${tpeOut.length} 班）改由台北車站東三門 24H 國光 1819 客運與專車疏運。`
    };
  } else {
    const a1Level = a1Total >= 18 ? 'high' : a1Total >= 8 ? 'medium' : 'low';
    const a1Label = a1Level === 'high' ? '出入境雙峰交會' : a1Level === 'medium' ? '進離城雙向活躍' : '車站秩序順暢';
    const checkInNote = ops.inTownCheckInOpen
      ? '於 A1 大廳辦理預辦登機、寄放行李或轉乘北捷往西門與中山'
      : '（註：A1 市區預辦登機 21:30 已打烊）搭機捷末班波段往返機場或轉乘北捷';
    a1Card = {
      hubId: 'a1_taipei',
      hubName: ops.inTownCheckInOpen ? '機捷 A1 台北車站（預辦登機 / 入境進城首站）' : '機捷 A1 台北車站（夜間進離城‧預辦已打烊）',
      direction: '雙向樞紐',
      window: '此刻 – 未來 2 小時',
      surgeLevel: a1Level,
      surgeLabel: a1Label,
      isNightClosed: false,
      topCountries: bothCountries,
      detail:
        a1Total > 0
          ? `近 2 小時桃園入境 ${tpeIn.length} 班與出境 ${tpeOut.length} 班交會：${fmtCountryNames(bothCountries)}旅客${checkInNote}`
          : '目前台北車站 A1 機捷大廳人流溫和，無明顯雙向排隊壅塞'
    };
  }

  // ③ 高鐵桃園站 A18（高鐵與機捷深夜 23:30–06:15 雙雙收班）
  let a18Card;
  if (!ops.airportMrtOpen || !ops.thsrOpen) {
    a18Card = {
      hubId: 'a18_thsr',
      hubName: '高鐵桃園站 (機捷 A18 轉乘南下)',
      direction: '高鐵＆機捷皆已收班',
      window: '06:00 機捷／06:15 高鐵首班',
      surgeLevel: 'low',
      surgeLabel: '🌙 高鐵＆機捷已收班',
      isNightClosed: true,
      topCountries: [],
      detail: '🌙 桃園機捷與台灣高鐵桃園站皆處於夜間收班時段（無南下列車）；深夜抵台欲赴中南部之旅客多於機場周邊休息，預計清晨 06:15 首班高鐵發車後才開始轉乘。'
    };
  } else {
    const a18Level = tpeIn.length >= 10 ? 'high' : tpeIn.length >= 4 ? 'medium' : 'low';
    const a18Label = a18Level === 'high' ? '南下轉乘人潮轉強' : a18Level === 'medium' ? '中南部轉乘穩健' : '轉乘餘裕充裕';
    a18Card = {
      hubId: 'a18_thsr',
      hubName: '高鐵桃園站 (機捷 A18 轉乘南下)',
      direction: '入境轉高鐵往台中/台南/高雄',
      window: '未來 60–110 分鐘',
      surgeLevel: a18Level,
      surgeLabel: a18Label,
      isNightClosed: false,
      topCountries: southCountries,
      detail:
        tpeIn.length > 0
          ? `推估部分來自${fmtCountryNames(southCountries)}的自由行旅客出關後將搭機捷普通車至 A18 轉乘高鐵南下台中、台南或高雄`
          : '目前由桃園機場轉高鐵南下之即時入境波段平緩，現場購票與轉乘從容'
    };
  }

  // ④ 高雄小港 KHH（高捷 R4）＆ 台中清泉崗 RMQ（深夜 00:00–06:25 為高捷收班與小港宵禁時段）
  let khhCard;
  const southImmediate = khhIn.length + khhOut.length + rmqIn.length + rmqOut.length;
  const southUpcomingMorning = khhInAll.length + khhOutAll.length;
  if (!ops.khhMrtOpen || ops.khhAirportCurfew) {
    khhCard = {
      hubId: 'khh_rmq_gateways',
      hubName: '高雄小港 KHH（高捷 R4）＆ 台中清泉崗 RMQ',
      direction: '深夜宵禁／高捷已收班',
      window: '05:55 高捷首班／06:30 早班復航',
      surgeLevel: 'low',
      surgeLabel: '🌙 宵禁＆高捷已收班',
      isNightClosed: true,
      topCountries: khhRmqCountries,
      detail:
        southUpcomingMorning > 0
          ? `🌙 高雄捷運 R4（00:15 收班）與小港／台中機場皆處深夜宵禁時段，目前無即時起降；官方班表預告清晨 06:55 起將有 ${southUpcomingMorning} 班高雄早班國際線陸續起降。`
          : '🌙 高雄捷運 R4 與中南部國際門戶目前處於深夜宵禁休眠時段，預計清晨 06:00 後恢復接駁。'
    };
  } else {
    const khhLevel = southImmediate >= 6 ? 'high' : southImmediate >= 2 ? 'medium' : 'low';
    const khhLabel = khhLevel === 'high' ? '中南門戶活躍高峰' : khhLevel === 'medium' ? '中南國際線接駁中' : '中南門戶平順';
    const southInCount = khhIn.length + rmqIn.length;
    const southOutCount = khhOut.length + rmqOut.length;
    const southDirHint = southOutCount > southInCount * 2
      ? '以離境赴機場報到為主，高捷紅線往 R4 小港機場與台中機場專車人潮升溫'
      : (southInCount > southOutCount
          ? '旅客出關後直搭高捷紅線往美麗島／駁二／墾丁快線或進台中逢甲商圈'
          : '高捷紅線 R4 站雙向進出與台中機場市區接駁穩定活躍');
    khhCard = {
      hubId: 'khh_rmq_gateways',
      hubName: '高雄小港 KHH（高捷 R4）＆ 台中清泉崗 RMQ',
      direction: southOutCount > southInCount * 2 ? '中南門戶早班離境波' : '中南部直飛國際門戶',
      window: '即時追蹤（未來 30–75 分鐘）',
      surgeLevel: khhLevel,
      surgeLabel: khhLabel,
      isNightClosed: false,
      topCountries: khhRmqCountries,
      detail:
        southImmediate > 0
          ? `近 2 小時高雄小港入境 ${khhIn.length}／出境 ${khhOut.length} 班、台中清泉崗入境 ${rmqIn.length}／出境 ${rmqOut.length} 班：${fmtCountryNames(khhRmqCountries)}航線${southDirHint}`
          : '目前高雄小港與台中清泉崗近 2 小時國際客機較少，高捷 R4 站與中台灣接駁順暢'
    };
  }

  return [a12Card, a1Card, a18Card, khhCard];
}

function formatTwHm(ms) {
  if (!Number.isFinite(ms)) return '';
  const tw = new Date(ms + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(tw.getUTCHours())}:${pad(tw.getUTCMinutes())}`;
}

function parseTwDateTimeMs(dateStr, timeStr) {
  const dm = String(dateStr || '').trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  const tm = String(timeStr || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!dm || !tm) return null;
  const y = Number(dm[1]);
  const mo = Number(dm[2]);
  const d = Number(dm[3]);
  const hh = Number(tm[1]);
  const mm = Number(tm[2]);
  const ss = Number(tm[3] || 0);
  if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(d) || !Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  return Date.UTC(y, mo - 1, d, hh, mm, ss) - 8 * 3600 * 1000;
}

function normalizeFlightMatchKey(rawFlightNo) {
  const clean = String(rawFlightNo || '').replace(/\s+/g, '').toUpperCase();
  const m = clean.match(/^([A-Z0-9]{2})0*(\d+[A-Z]?)$/);
  return m ? `${m[1]}${m[2]}` : clean;
}

function mapOfficialFlightStatus(rawStatus, dir) {
  const s = String(rawStatus || '').trim();
  if (/已到|ARRIVED/i.test(s)) return '已落地';
  if (/出發|DEPARTED/i.test(s)) return '已起飛';
  if (/登機|BOARDING/i.test(s)) return '登機中';
  if (/報到|CHECK-?IN/i.test(s)) return '報到中';
  if (/最後召集|FINAL\s*CALL/i.test(s)) return '最後召集';
  if (/延誤|DELAY/i.test(s)) return '延誤';
  if (/時間更改|SCHEDULE\s*CHANGE/i.test(s)) return '時間更改';
  if (/準時|ON\s*TIME/i.test(s)) return '準時';
  return dir === 'in' ? '表定進場' : '表定起飛';
}

function buildInboundTransitWindows(destIata, landMs, etaMin) {
  const baseMs = Number.isFinite(landMs) ? landMs : Date.now() + Math.max(0, Number(etaMin) || 0) * 60000;
  if (destIata === 'TSA') {
    const cStartMs = baseMs + 25 * 60000;
    const ops = getTaiwanTransitOps(cStartMs);
    const cStart = formatTwHm(cStartMs);
    const cEnd = formatTwHm(baseMs + 45 * 60000);
    return {
      customsWindowLabel: ops.taipeiMrtOpen
        ? `預計 ${cStart}–${cEnd} 出關搭捷運文湖線`
        : `預計 ${cStart}–${cEnd} 出關（北捷已收班 ➔ 搭計程車／夜班車）`,
      cityArrivalLabel: `預計 ${formatTwHm(baseMs + 40 * 60000)}–${formatTwHm(baseMs + 65 * 60000)} 抵達中山／信義商圈`
    };
  }
  if (destIata === 'KHH') {
    const cStartMs = baseMs + 25 * 60000;
    const ops = getTaiwanTransitOps(cStartMs);
    const cStart = formatTwHm(cStartMs);
    const cEnd = formatTwHm(baseMs + 50 * 60000);
    return {
      customsWindowLabel: ops.khhMrtOpen
        ? `預計 ${cStart}–${cEnd} 出關搭高捷紅線 R4`
        : `預計 ${cStart}–${cEnd} 出關（高捷已收班 ➔ 搭計程車／專車）`,
      cityArrivalLabel: `預計 ${formatTwHm(baseMs + 45 * 60000)}–${formatTwHm(baseMs + 80 * 60000)} 抵美麗島／駁二／高鐵左營`
    };
  }
  if (destIata === 'RMQ') {
    return {
      customsWindowLabel: `預計 ${formatTwHm(baseMs + 25 * 60000)}–${formatTwHm(baseMs + 45 * 60000)} 出關搭台灣好行／客運`,
      cityArrivalLabel: `預計 ${formatTwHm(baseMs + 50 * 60000)}–${formatTwHm(baseMs + 85 * 60000)} 抵達逢甲夜市／台中車站`
    };
  }
  // 桃園國際機場 TPE：精準比對出關時刻機捷是否營運（05:55–23:35）
  const cStartMs = baseMs + 40 * 60000;
  const cEndMs = baseMs + 75 * 60000;
  const opsStart = getTaiwanTransitOps(cStartMs);
  const opsEnd = getTaiwanTransitOps(cEndMs);
  const cStart = formatTwHm(cStartMs);
  const cEnd = formatTwHm(cEndMs);
  if (!opsStart.airportMrtOpen && !opsEnd.airportMrtOpen) {
    return {
      customsWindowLabel: `預計 ${cStart}–${cEnd} 出關（機捷停駛 ➔ 搭 24H 國光 1819／計程車）`,
      cityArrivalLabel: `預計 ${formatTwHm(baseMs + 85 * 60000)}–${formatTwHm(baseMs + 125 * 60000)} 抵台北車站東三門／西門旅宿`
    };
  }
  if (!opsStart.airportMrtOpen && opsEnd.airportMrtOpen) {
    return {
      customsWindowLabel: `預計 ${cStart}–${cEnd} 出關（銜接 05:57 機捷首班車／1819 客運）`,
      cityArrivalLabel: `預計 ${formatTwHm(baseMs + 80 * 60000)}–${formatTwHm(baseMs + 118 * 60000)} 抵台北車站／西門商圈`
    };
  }
  return {
    customsWindowLabel: `預計 ${cStart}–${cEnd} 出關搭機捷／客運`,
    cityArrivalLabel: `預計 ${formatTwHm(baseMs + 80 * 60000)}–${formatTwHm(baseMs + 118 * 60000)} 抵台北車站／西門商圈`
  };
}

// 同步抓取桃園國際機場 (TPE) 與高雄國際機場 (KHH) 官方零金鑰即時航班班表
async function fetchOfficialTaiwanAirportSchedules(opts = {}) {
  const nowMs = Date.now();
  const twNow = new Date(nowMs + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const todayStr = `${twNow.getUTCFullYear()}/${pad(twNow.getUTCMonth() + 1)}/${pad(twNow.getUTCDate())}`;

  const tpeMapIn = new Map();
  const tpeMapOut = new Map();
  const officialIn = [];
  const officialOut = [];
  const sources = [];

  const [tpeRes, khhArrRes, khhDepRes] = await Promise.allSettled([
    safeFetch('https://www.taoyuan-airport.com/uploads/flightx/a_flight_v4.txt', {
      timeoutMs: 7500,
      maxBytes: 3 * 1024 * 1024,
      headers: { Accept: 'text/plain,*/*' },
      isDisallowedRedirectHost: opts.isDisallowedRedirectHost
    }),
    safeFetch('https://www.kia.gov.tw/Announce/NewsArea/InstantSchedule_INTARR.json', {
      timeoutMs: 6500,
      headers: { Accept: 'application/json' },
      isDisallowedRedirectHost: opts.isDisallowedRedirectHost
    }),
    safeFetch('https://www.kia.gov.tw/Announce/NewsArea/InstantSchedule_INTDEP.json', {
      timeoutMs: 6500,
      headers: { Accept: 'application/json' },
      isDisallowedRedirectHost: opts.isDisallowedRedirectHost
    })
  ]);

  // 1. 解析桃園國際機場 TPE 官方 Big5 即時班表（自動剔除共掛班號、貨機與取消班次）
  if (tpeRes.status === 'fulfilled' && tpeRes.value.ok && tpeRes.value.buffer) {
    try {
      const txt = new TextDecoder('big5').decode(tpeRes.value.buffer);
      const lines = txt.split(/\r?\n/);
      let tpeCount = 0;
      for (const line of lines) {
        if (!line || line.indexOf(',') < 0) continue;
        const cols = line.split(',');
        if (cols.length < 15) continue;
        const terminalRaw = String(cols[0] || '').trim();
        const dirRaw = String(cols[1] || '').trim().toUpperCase();
        if (dirRaw !== 'A' && dirRaw !== 'D') continue;
        const dir = dirRaw === 'A' ? 'in' : 'out';
        const airlineCode = String(cols[2] || '').trim().toUpperCase();
        const airlineZh = String(cols[3] || '').trim();
        const flightDigits = String(cols[4] || '').trim();
        const gate = String(cols[5] || '').trim();
        const schedDate = String(cols[6] || '').trim();
        const schedTimeRaw = String(cols[7] || '').trim();
        const actDate = String(cols[8] || '').trim();
        const actTimeRaw = String(cols[9] || '').trim();
        const remoteIata = String(cols[10] || '').trim().toUpperCase();
        const remoteZh = String(cols[12] || '').trim();
        const statusRaw = String(cols[13] || '').trim();
        const aircraft = String(cols[14] || '').trim();
        const carousel = String(cols[18] || '').trim();
        const counter = String(cols[19] || '').trim();

        // 跳過無實體機型的聯營共掛班號、取消班次、貨機與台灣國內線
        if (!aircraft || !airlineCode || !flightDigits || !remoteIata) continue;
        if (/取消|CANCEL/i.test(statusRaw)) continue;
        if (TW_DOMESTIC_IATAS.has(remoteIata)) continue;
        const flightNo = `${airlineCode}${flightDigits.replace(/^0+(?=\d)/, '')}`;
        if (isLikelyCargoFlight(flightNo, flightNo, airlineCode, aircraft) || /貨機|CARGO|FREIGHT/i.test(`${airlineZh} ${aircraft}`)) continue;

        const schedMs = parseTwDateTimeMs(schedDate, schedTimeRaw);
        const actMs = parseTwDateTimeMs(actDate, actTimeRaw);
        const effMs = Number.isFinite(actMs) ? actMs : schedMs;
        if (!Number.isFinite(effMs)) continue;

        const delayMin = Number.isFinite(schedMs) && Number.isFinite(actMs)
          ? Math.round((actMs - schedMs) / 60000)
          : 0;
        const matchKey = normalizeFlightMatchKey(flightNo);
        const rec = {
          twAirport: 'TPE',
          dir,
          flightNo,
          matchKey,
          airline: (airlineZh ? airlineZh.replace(/韓商泰瑞航空/g, "德威航空 (T'way)") : '') || resolveAirlineName(flightNo, flightNo, airlineCode),
          remoteIata,
          remoteName: remoteZh || resolveAirportInfo(remoteIata).name,
          terminal: terminalRaw === '1' || terminalRaw === '2' ? `T${terminalRaw}` : '',
          gate: gate && gate !== '-' ? gate : '',
          aircraft,
          baggageCarousel: dir === 'in' && carousel ? carousel : '',
          checkInCounter: dir === 'out' && counter ? counter : '',
          scheduledTime: formatTwHm(schedMs),
          estimatedTime: formatTwHm(effMs),
          scheduledMs: schedMs,
          effectiveMs: effMs,
          delayMin,
          statusText: mapOfficialFlightStatus(statusRaw, dir),
          isOfficialActual: /已到|ARRIVED|出發|DEPARTED/i.test(statusRaw),
          dataSource: 'official'
        };

        // 同班號可能出現在昨/今/明三天，保留離此刻最近的一筆
        const targetMap = dir === 'in' ? tpeMapIn : tpeMapOut;
        const prev = targetMap.get(matchKey);
        if (!prev || Math.abs(effMs - nowMs) < Math.abs(prev.effectiveMs - nowMs)) {
          targetMap.set(matchKey, rec);
        }
        // 收錄 [過去 45 分鐘 ~ 未來 5 小時] 供即時時間軸與航班列表融合
        const deltaMinFromNow = (effMs - nowMs) / 60000;
        if (dir === 'in' && deltaMinFromNow >= -45 && deltaMinFromNow <= 300) {
          officialIn.push(rec);
          tpeCount += 1;
        } else if (dir === 'out' && deltaMinFromNow >= -35 && deltaMinFromNow <= 270) {
          officialOut.push(rec);
          tpeCount += 1;
        }
      }
      if (tpeCount > 0 || tpeMapIn.size > 0 || tpeMapOut.size > 0) sources.push('桃園機場官方班表');
    } catch (_) {}
  }

  // 2. 解析高雄國際機場 KHH 官方即時 JSON（入境＋出境）
  const parseKhhList = (arr, dir) => {
    if (!Array.isArray(arr)) return 0;
    let cnt = 0;
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const flightNo = normalizeFlightMatchKey(item.airLineNum || '');
      const remoteIata = String(dir === 'in' ? item.upAirportCode : item.goalAirportCode || '').trim().toUpperCase();
      const remoteName = String(dir === 'in' ? item.upAirportName : item.goalAirportName || '').trim();
      const statusRaw = String(item.airFlyStatus || '').trim();
      if (!flightNo || !remoteIata || TW_DOMESTIC_IATAS.has(remoteIata) || /取消|CANCEL/i.test(statusRaw)) continue;
      if (isLikelyCargoFlight(flightNo, flightNo, String(item.airLineCode || ''), String(item.airPlaneType || ''))) continue;

      const schedMs = parseTwDateTimeMs(todayStr, item.expectTime);
      let actMs = item.realTime ? parseTwDateTimeMs(todayStr, item.realTime) : null;
      // 跨午夜延誤或提前班次補正（例：預定 23:45 延誤至隔日 00:15，避免 delayMin 誤算為 -1410 分）
      if (Number.isFinite(schedMs) && Number.isFinite(actMs)) {
        if (actMs - schedMs < -12 * 3600000) actMs += 86400000;
        else if (actMs - schedMs > 12 * 3600000) actMs -= 86400000;
      }
      const effMs = Number.isFinite(actMs) ? actMs : schedMs;
      if (!Number.isFinite(effMs)) continue;

      const delayMin = Number.isFinite(schedMs) && Number.isFinite(actMs)
        ? Math.round((actMs - schedMs) / 60000)
        : null;
      const rec = {
        twAirport: 'KHH',
        dir,
        flightNo,
        matchKey: flightNo,
        airline: (String(item.airLineName || '').trim().replace(/泰瑞航空/g, '德威航空')) || resolveAirlineName(flightNo, flightNo, String(item.airLineCode || '')),
        remoteIata,
        remoteName: remoteName || resolveAirportInfo(remoteIata).name,
        terminal: '國際航廈',
        gate: String(item.airBoardingGate || '').trim(),
        aircraft: String(item.airPlaneType || '').trim(),
        baggageCarousel: '',
        checkInCounter: dir === 'out' && item.checkInIsland ? `${item.checkInIsland}島` : '',
        scheduledTime: formatTwHm(schedMs),
        estimatedTime: formatTwHm(effMs),
        scheduledMs: schedMs,
        effectiveMs: effMs,
        delayMin,
        statusText: mapOfficialFlightStatus(statusRaw, dir),
        isOfficialActual: Boolean(item.realTime) && /已到|抵達|離站|起飛|ARRIVED|DEPARTED/i.test(statusRaw),
        dataSource: 'official'
      };
      const targetMap = dir === 'in' ? tpeMapIn : tpeMapOut;
      const mapKey = `KHH:${flightNo}`;
      targetMap.set(mapKey, rec);
      if (!targetMap.has(flightNo)) targetMap.set(flightNo, rec);

      const deltaMinFromNow = (effMs - nowMs) / 60000;
      if (dir === 'in' && deltaMinFromNow >= -45 && deltaMinFromNow <= 420) {
        officialIn.push(rec);
        cnt += 1;
      } else if (dir === 'out' && deltaMinFromNow >= -35 && deltaMinFromNow <= 420) {
        officialOut.push(rec);
        cnt += 1;
      }
    }
    return cnt;
  };

  let khhLoaded = 0;
  if (khhArrRes.status === 'fulfilled' && khhArrRes.value.ok) {
    try { khhLoaded += parseKhhList(khhArrRes.value.json(), 'in'); } catch (_) {}
  }
  if (khhDepRes.status === 'fulfilled' && khhDepRes.value.ok) {
    try { khhLoaded += parseKhhList(khhDepRes.value.json(), 'out'); } catch (_) {}
  }
  if (khhLoaded > 0) sources.push('高雄小港官方班表');

  return {
    tpeMapIn,
    tpeMapOut,
    officialIn,
    officialOut,
    sources
  };
}

async function fetchLiveTaiwanFlights(opts = {}) {
  const force = Boolean(opts.force);
  const now = Date.now();
  if (!force && upstreamCache.flights.data && now < upstreamCache.flights.expireAt) {
    return upstreamCache.flights.data;
  }
  if (upstreamCache.flights.inFlight) return upstreamCache.flights.inFlight;

  const task = (async () => {
    try {
      const frUrl =
        'https://data-cloud.flightradar24.com/zones/fcgi/feed.js' +
        '?bounds=27.8,21.5,117.5,125.5&faa=1&satellite=1&mlat=1&flarm=1&adsb=1&gnd=1&air=1&vehicles=0&estimated=1&maxage=14400&gliders=0&stats=1';

      const [frSettled, officialSched] = await Promise.all([
        safeFetch(frUrl, {
          timeoutMs: 7500,
          headers: {
            Accept: 'application/json,text/plain,*/*',
            Origin: 'https://www.flightradar24.com',
            Referer: 'https://www.flightradar24.com/'
          },
          isDisallowedRedirectHost: opts.isDisallowedRedirectHost
        }).catch(() => null),
        fetchOfficialTaiwanAirportSchedules(opts).catch(() => ({
          tpeMapIn: new Map(),
          tpeMapOut: new Map(),
          officialIn: [],
          officialOut: [],
          sources: []
        }))
      ]);

      const frJson = frSettled && frSettled.ok ? frSettled.json() : null;
      const hasFr = Boolean(frJson && typeof frJson === 'object');
      if (!hasFr && officialSched.officialIn.length === 0 && officialSched.officialOut.length === 0) {
        throw new Error('即時雷達與官方機場班表皆暫時無法連線');
      }

      const inboundList = [];
      const outboundList = [];
      const seenFlightKeys = new Set();
      const byCountryMap = new Map();

      const addCountryStat = (countryCode, countryName, flag, isInbound) => {
        const key = countryCode || 'OTHER';
        const prev = byCountryMap.get(key) || {
          code: key,
          name: countryName || (COUNTRY_META[key]?.name || '其他國際'),
          flag: flag || (COUNTRY_META[key]?.flag || '🌐'),
          inbound: 0,
          outbound: 0,
          total: 0
        };
        if (isInbound) prev.inbound += 1;
        else prev.outbound += 1;
        prev.total += 1;
        byCountryMap.set(key, prev);
      };

      const lookupOfficial = (dir, twAirport, flightNo) => {
        const m = dir === 'in' ? officialSched.tpeMapIn : officialSched.tpeMapOut;
        const k = normalizeFlightMatchKey(flightNo);
        return m.get(`${twAirport}:${k}`) || m.get(k) || null;
      };

      // 第一層：FlightRadar24 台灣空域即時 ADS-B 雷達（自動融合官方表定／預估起降時刻、航廈、登機門與機型）
      if (hasFr) {
        for (const [, v] of Object.entries(frJson)) {
          if (!Array.isArray(v) || v.length < 16) continue;
          const fLat = Number(v[1]);
          const fLon = Number(v[2]);
          if (!Number.isFinite(fLat) || !Number.isFinite(fLon)) continue;

          const altFt = Math.max(0, Math.round(Number(v[4]) || 0));
          const gsKts = Math.max(0, Math.round(Number(v[5]) || 0));
          const acCode = String(v[8] || '').trim().toUpperCase();
          const reg = String(v[9] || '').trim();
          const origIata = String(v[11] || '').trim().toUpperCase();
          const destIata = String(v[12] || '').trim().toUpperCase();
          const iataNo = String(v[13] || '').trim().toUpperCase();
          const onGround = Number(v[14]) === 1 || altFt === 0;
          const vRate = Math.round(Number(v[15]) || 0);
          const callsign = String(v[16] || '').trim().toUpperCase();
          const airlineIcao = String(v[18] || '').trim().toUpperCase();
          const flightNo = iataNo || callsign || reg;
          if (!flightNo || /^@+$/.test(flightNo)) continue;
          if (!origIata || !destIata) continue;

          if (TW_DOMESTIC_IATAS.has(origIata) && TW_DOMESTIC_IATAS.has(destIata)) continue;
          if (isLikelyCargoFlight(iataNo, callsign, airlineIcao, acCode)) continue;

          const isInboundTw = Boolean(TAIWAN_INTL_GATEWAYS[destIata]) && !TW_DOMESTIC_IATAS.has(origIata);
          const isOutboundTw = Boolean(TAIWAN_INTL_GATEWAYS[origIata]) && !TW_DOMESTIC_IATAS.has(destIata);
          if (!isInboundTw && !isOutboundTw) continue;

          const normNo = normalizeFlightMatchKey(flightNo);
          const dedupKey = `${isInboundTw ? 'IN' : 'OUT'}:${normNo}:${origIata}:${destIata}`;
          if (seenFlightKeys.has(dedupKey)) continue;
          seenFlightKeys.add(dedupKey);

          const airline = resolveAirlineName(iataNo, callsign, airlineIcao);

          if (isInboundTw) {
            const gw = TAIWAN_INTL_GATEWAYS[destIata];
            const originInfo = resolveAirportInfo(origIata);
            const distKm = haversineKm(fLat, fLon, gw.lat, gw.lon);
            const off = lookupOfficial('in', destIata, normNo);

            let statusText = '飛抵台灣空域中';
            let etaMin;
            if ((onGround || altFt < 150) && distKm <= 10) {
              statusText = '已降落滑行';
              etaMin = 0;
            } else {
              if (altFt <= 2800 && distKm <= 35) statusText = '最後進場降落';
              else if (vRate <= -250 || altFt <= 26000) statusText = '下降進場中';

              const rawKmh = gsKts > 60 ? gsKts * 1.852 : 520;
              const effKmh = distKm <= 40 ? clamp(rawKmh * 0.78, 250, 420) : clamp(rawKmh * 0.9, 360, 820);
              const approachBuffer = altFt > 12000 ? 7 : altFt > 3000 ? 4 : 2;
              etaMin = clamp(Math.round((distKm / effKmh) * 60 + approachBuffer), 2, 160);
            }

            const radarEstMs = now + etaMin * 60000;
            const landMs = off && off.isOfficialActual ? off.effectiveMs : radarEstMs;
            const scheduledTime = off ? off.scheduledTime : '';
            const estimatedTime = off && off.isOfficialActual ? off.estimatedTime : formatTwHm(radarEstMs);
            const delayMin = off && Number.isFinite(off.scheduledMs)
              ? Math.round((landMs - off.scheduledMs) / 60000)
              : null;
            const { customsWindowLabel, cityArrivalLabel } = buildInboundTransitWindows(destIata, landMs, etaMin);

            inboundList.push({
              flightNo,
              airline: (off && off.airline) || airline,
              originIata: origIata,
              originName: originInfo.name,
              destIata,
              countryCode: originInfo.countryCode,
              countryName: originInfo.countryName,
              flag: originInfo.flag,
              statusText,
              altFt,
              gsKts,
              etaMin,
              scheduledTime,
              estimatedTime,
              effectiveMs: landMs,
              delayMin,
              terminal: off ? off.terminal : '',
              gate: off ? off.gate : '',
              aircraft: (off && off.aircraft) || acCode,
              baggageCarousel: off ? off.baggageCarousel : '',
              radarLive: true,
              dataSource: off ? 'radar+official' : 'radar',
              customsWindowLabel,
              cityArrivalLabel
            });
            addCountryStat(originInfo.countryCode, originInfo.countryName, originInfo.flag, true);
          } else {
            const destInfo = resolveAirportInfo(destIata);
            const off = lookupOfficial('out', origIata, normNo);
            let statusText = '出境爬升中';
            if (onGround || altFt < 150) statusText = '跑道滑行待飛';
            else if (altFt <= 5000) statusText = '剛起飛爬升';

            const estTakeoffMinAgo = onGround || altFt < 150 ? 0 : clamp(Math.round(altFt / 1600), 2, 35);
            const estDepMs = off && Number.isFinite(off.effectiveMs) ? off.effectiveMs : (now - estTakeoffMinAgo * 60000);
            const scheduledTime = off ? off.scheduledTime : '';
            const estimatedTime = off ? off.estimatedTime : formatTwHm(estDepMs);
            const delayMin = off && Number.isFinite(off.scheduledMs)
              ? Math.round((estDepMs - off.scheduledMs) / 60000)
              : null;

            outboundList.push({
              flightNo,
              airline: (off && off.airline) || airline,
              originIata: origIata,
              destIata,
              destName: destInfo.name,
              countryCode: destInfo.countryCode,
              countryName: destInfo.countryName,
              flag: destInfo.flag,
              statusText,
              altFt,
              gsKts,
              scheduledTime,
              estimatedTime,
              effectiveMs: estDepMs,
              delayMin,
              terminal: off ? off.terminal : '',
              gate: off ? off.gate : '',
              aircraft: (off && off.aircraft) || acCode,
              checkInCounter: off ? off.checkInCounter : '',
              radarLive: true,
              dataSource: off ? 'radar+official' : 'radar'
            });
            addCountryStat(destInfo.countryCode, destInfo.countryName, destInfo.flag, false);
          }
        }
      }

      // 第二層：併入桃園 TPE ＋ 高雄 KHH 官方即時班表（最近剛落地／剛起飛與未來 4–6 小時即將起降客機）
      for (const rec of officialSched.officialIn) {
        const dedupKey = `IN:${rec.matchKey}:${rec.remoteIata}:${rec.twAirport}`;
        if (seenFlightKeys.has(dedupKey)) continue;
        seenFlightKeys.add(dedupKey);

        const originInfo = resolveAirportInfo(rec.remoteIata);
        const etaMin = Math.max(0, Math.round((rec.effectiveMs - now) / 60000));
        const { customsWindowLabel, cityArrivalLabel } = buildInboundTransitWindows(rec.twAirport, rec.effectiveMs, etaMin);
        inboundList.push({
          flightNo: rec.flightNo,
          airline: rec.airline,
          originIata: rec.remoteIata,
          originName: originInfo.name || rec.remoteName,
          destIata: rec.twAirport,
          countryCode: originInfo.countryCode,
          countryName: originInfo.countryName,
          flag: originInfo.flag,
          statusText: rec.statusText,
          altFt: 0,
          etaMin,
          scheduledTime: rec.scheduledTime,
          estimatedTime: rec.estimatedTime,
          effectiveMs: rec.effectiveMs,
          delayMin: rec.delayMin,
          terminal: rec.terminal,
          gate: rec.gate,
          aircraft: rec.aircraft,
          baggageCarousel: rec.baggageCarousel,
          radarLive: false,
          dataSource: 'official',
          customsWindowLabel,
          cityArrivalLabel
        });
        addCountryStat(originInfo.countryCode, originInfo.countryName, originInfo.flag, true);
      }

      for (const rec of officialSched.officialOut) {
        const dedupKey = `OUT:${rec.matchKey}:${rec.twAirport}:${rec.remoteIata}`;
        if (seenFlightKeys.has(dedupKey)) continue;
        seenFlightKeys.add(dedupKey);

        const destInfo = resolveAirportInfo(rec.remoteIata);
        outboundList.push({
          flightNo: rec.flightNo,
          airline: rec.airline,
          originIata: rec.twAirport,
          destIata: rec.remoteIata,
          destName: destInfo.name || rec.remoteName,
          countryCode: destInfo.countryCode,
          countryName: destInfo.countryName,
          flag: destInfo.flag,
          statusText: rec.statusText,
          altFt: 0,
          scheduledTime: rec.scheduledTime,
          estimatedTime: rec.estimatedTime,
          effectiveMs: rec.effectiveMs,
          delayMin: rec.delayMin,
          terminal: rec.terminal,
          gate: rec.gate,
          aircraft: rec.aircraft,
          checkInCounter: rec.checkInCounter,
          radarLive: false,
          dataSource: 'official'
        });
        addCountryStat(destInfo.countryCode, destInfo.countryName, destInfo.flag, false);
      }

      // 依預估／實際起降時刻排序，並保留非桃園機場（TSA/KHH/RMQ）名額避免被桃園大量班次截斷
      inboundList.sort((a, b) => (Number(a.effectiveMs || Infinity) - Number(b.effectiveMs || Infinity)));
      outboundList.sort((a, b) => (Number(a.effectiveMs || Infinity) - Number(b.effectiveMs || Infinity)));

      const selectBalancedFlights = (list, limit, getGw) => {
        if (list.length <= limit) return list;
        // 優先保留即將起降或剛起降 15 分鐘內的最新班次，避免早班尖峰已起飛舊班機擠掉未來班次
        const upcoming = list.filter((f) => Number(f.effectiveMs || Infinity) >= now - 15 * 60000);
        const past = list.filter((f) => Number(f.effectiveMs || Infinity) < now - 15 * 60000).reverse();
        const prioritized = [...upcoming, ...past];
        const nonTpe = prioritized.filter((f) => getGw(f) !== 'TPE').slice(0, 10);
        const nonTpeSet = new Set(nonTpe);
        const tpe = prioritized.filter((f) => !nonTpeSet.has(f)).slice(0, Math.max(0, limit - nonTpe.length));
        return [...tpe, ...nonTpe].sort((a, b) => (Number(a.effectiveMs || Infinity) - Number(b.effectiveMs || Infinity)));
      };

      const selectedInbound = selectBalancedFlights(inboundList, 34, (f) => f.destIata);
      const selectedOutbound = selectBalancedFlights(outboundList, 28, (f) => f.originIata);

      // 建立專供「接下來會發生什麼」與預測面板使用的精選即時起降時間軸（未來 4 小時與剛起降最即時班次）
      const timelineCandidates = [
        ...inboundList.map((f) => ({
          dir: 'in',
          flightNo: f.flightNo,
          airline: f.airline,
          flag: f.flag,
          countryCode: f.countryCode,
          countryName: f.countryName,
          twAirport: f.destIata,
          remoteIata: f.originIata,
          remoteName: f.originName,
          scheduledTime: f.scheduledTime || '',
          estimatedTime: f.estimatedTime || '',
          effectiveMs: Number(f.effectiveMs || now),
          delayMin: Number.isFinite(Number(f.delayMin)) ? Number(f.delayMin) : null,
          terminal: f.terminal || '',
          gate: f.gate || '',
          baggageCarousel: f.baggageCarousel || '',
          aircraft: f.aircraft || '',
          statusText: f.statusText,
          radarLive: Boolean(f.radarLive),
          etaMin: Number.isFinite(Number(f.etaMin)) ? Number(f.etaMin) : null,
          customsWindowLabel: f.customsWindowLabel || '',
          cityArrivalLabel: f.cityArrivalLabel || ''
        })),
        ...outboundList.map((f) => ({
          dir: 'out',
          flightNo: f.flightNo,
          airline: f.airline,
          flag: f.flag,
          countryCode: f.countryCode,
          countryName: f.countryName,
          twAirport: f.originIata,
          remoteIata: f.destIata,
          remoteName: f.destName,
          scheduledTime: f.scheduledTime || '',
          estimatedTime: f.estimatedTime || '',
          effectiveMs: Number(f.effectiveMs || now),
          delayMin: Number.isFinite(Number(f.delayMin)) ? Number(f.delayMin) : null,
          terminal: f.terminal || '',
          gate: f.gate || '',
          checkInCounter: f.checkInCounter || '',
          aircraft: f.aircraft || '',
          statusText: f.statusText,
          radarLive: Boolean(f.radarLive),
          etaMin: null,
          customsWindowLabel: '',
          cityArrivalLabel: ''
        }))
      ];

      // 優先挑選出境＋入境均衡、時間最靠近當下的 12 班（先即將到來的未來班機，再補剛落地/剛起飛）
      const futureIn = timelineCandidates.filter((x) => x.dir === 'in' && x.effectiveMs >= now - 15 * 60000).sort((a, b) => a.effectiveMs - b.effectiveMs);
      const futureOut = timelineCandidates.filter((x) => x.dir === 'out' && x.effectiveMs >= now - 15 * 60000).sort((a, b) => a.effectiveMs - b.effectiveMs);
      const recentFallback = timelineCandidates.filter((x) => x.effectiveMs < now - 15 * 60000).sort((a, b) => b.effectiveMs - a.effectiveMs);
      const upcomingTimeline = [];
      const seenTl = new Set();
      const pushUnique = (item) => {
        if (!item) return;
        const k = `${item.dir}:${item.flightNo}:${item.twAirport}`;
        if (seenTl.has(k)) return;
        seenTl.add(k);
        upcomingTimeline.push(item);
      };
      for (let i = 0; i < 6; i += 1) {
        if (futureIn[i]) pushUnique(futureIn[i]);
        if (futureOut[i]) pushUnique(futureOut[i]);
      }
      for (const item of [...futureIn.slice(6), ...futureOut.slice(6), ...recentFallback]) {
        if (upcomingTimeline.length >= 12) break;
        pushUnique(item);
      }
      upcomingTimeline.sort((a, b) => a.effectiveMs - b.effectiveMs);

      const byCountry = Array.from(byCountryMap.values())
        .sort((a, b) => (b.total - a.total) || (b.inbound - a.inbound));

      const airportTransitSurge = buildAirportTransitSurge(inboundList, outboundList, now);
      const countGw = (code) => ({
        iata: code,
        name: TAIWAN_INTL_GATEWAYS[code]?.name || code,
        inbound: inboundList.filter((f) => f.destIata === code).length,
        outbound: outboundList.filter((f) => f.originIata === code).length
      });
      const byAirport = {
        TPE: countGw('TPE'),
        TSA: countGw('TSA'),
        KHH: countGw('KHH'),
        RMQ: countGw('RMQ')
      };

      const sourceParts = [];
      if (hasFr) sourceParts.push('FlightRadar24 即時空域雷達');
      if (officialSched.sources.length > 0) sourceParts.push(...officialSched.sources);

      const result = {
        ok: true,
        source: `${sourceParts.join(' ＋ ')}（全台 4 機場 TPE/TSA/KHH/RMQ）`,
        inboundCount: inboundList.length,
        outboundCount: outboundList.length,
        byAirport,
        byCountry,
        inboundList: selectedInbound,
        outboundList: selectedOutbound,
        upcomingTimeline: upcomingTimeline.slice(0, 12),
        airportTransitSurge
      };

      upstreamCache.flights.data = result;
      upstreamCache.flights.expireAt = Date.now() + FLIGHTS_TTL_MS;
      return result;
    } catch (err) {
      if (upstreamCache.flights.data) {
        return { ...upstreamCache.flights.data, stale: true };
      }
      return {
        ok: false,
        source: '全台 4 大國際機場即時雷達與官方班表 (TPE/TSA/KHH/RMQ)',
        inboundCount: 0,
        outboundCount: 0,
        byAirport: {
          TPE: { iata: 'TPE', name: '桃園國際機場', inbound: 0, outbound: 0 },
          TSA: { iata: 'TSA', name: '台北松山機場', inbound: 0, outbound: 0 },
          KHH: { iata: 'KHH', name: '高雄國際機場 (小港)', inbound: 0, outbound: 0 },
          RMQ: { iata: 'RMQ', name: '台中清泉崗國際機場', inbound: 0, outbound: 0 }
        },
        byCountry: [],
        inboundList: [],
        outboundList: [],
        upcomingTimeline: [],
        airportTransitSurge: buildAirportTransitSurge([], []),
        error: err ? err.message : '即時航班雷達暫時無法連線'
      };
    }
  })().finally(() => {
    upstreamCache.flights.inFlight = null;
  });

  upstreamCache.flights.inFlight = task;
  return task;
}

// ---------- Google Search Autocomplete（5 國 × 3 類） ----------

const GOOGLE_SUGGEST_QUERIES = [
  {
    countryCode: 'JP',
    countryName: '日本',
    flag: '🇯🇵',
    lang: 'ja',
    hl: 'ja',
    gl: 'jp',
    seeds: {
      travel: '台湾旅行 ',
      food: '台北 グルメ ',
      stay: '台北 ホテル '
    }
  },
  {
    countryCode: 'KR',
    countryName: '韓國',
    flag: '🇰🇷',
    lang: 'ko',
    hl: 'ko',
    gl: 'kr',
    seeds: {
      travel: '대만 여행 ',
      food: '타이베이 맛집 ',
      stay: '타이베이 호텔 '
    }
  },
  {
    countryCode: 'EN',
    countryName: '歐美英語圈',
    flag: '🇺🇸',
    lang: 'en',
    hl: 'en',
    gl: 'us',
    seeds: {
      travel: 'taiwan travel ',
      food: 'taipei food ',
      stay: 'taipei hotel '
    }
  },
  {
    countryCode: 'TH',
    countryName: '泰國',
    flag: '🇹🇭',
    lang: 'th',
    hl: 'th',
    gl: 'th',
    seeds: {
      travel: 'เที่ยวไต้หวัน ',
      food: 'ของกิน ไทเป ',
      stay: 'ที่พัก ไทเป '
    }
  },
  {
    countryCode: 'VN',
    countryName: '越南',
    flag: '🇻🇳',
    lang: 'vi',
    hl: 'vi',
    gl: 'vn',
    seeds: {
      travel: 'du lịch đài loan ',
      food: 'món ngon đài loan ',
      stay: 'khách sạn đài bắc '
    }
  },
  {
    countryCode: 'HK',
    countryName: '香港',
    flag: '🇭🇰',
    lang: 'zh',
    hl: 'zh-HK',
    gl: 'hk',
    seeds: {
      travel: '台灣自由行 ',
      food: '台北美食 ',
      stay: '台北酒店 '
    }
  },
  {
    countryCode: 'SG',
    countryName: '新加坡／新馬',
    flag: '🇸🇬',
    lang: 'en',
    hl: 'en',
    gl: 'sg',
    seeds: {
      travel: 'taiwan travel ',
      food: 'taipei food ',
      stay: 'taipei hotel '
    }
  },
  {
    countryCode: 'ID',
    countryName: '印尼',
    flag: '🇮🇩',
    lang: 'id',
    hl: 'id',
    gl: 'id',
    seeds: {
      travel: 'wisata taiwan ',
      food: 'kuliner taipei ',
      stay: 'hotel taipei '
    }
  }
];

function polishSuggestZh(zhRaw, origQuery) {
  let s = String(zhRaw || '').trim();
  const q = String(origQuery || '').trim();
  if (!s) return '';
  // 修正常見外語熱搜詞機翻生硬處與台灣在地慣用語
  if (/디시/.test(q)) {
    if (/가지마라/.test(q)) s = '台灣旅遊避雷討論 (DCInside 論壇)';
    else s = s.replace(/洗碗機|盤子|菜餚|特區|迪西|DC(?!Inside)/gi, 'DCInside 論壇');
  }
  if (/맛집/.test(q)) s = s.replace(/美味的餐廳|好餐廳/g, '必吃美食');
  if (/travel\s+advisory/i.test(q)) s = s.replace(/旅遊諮詢|旅遊建議|旅行建議/g, '旅遊警示');
  if (/ホテル\s*おすすめ\s*日本人/.test(q)) s = '日本人推薦台北飯店';
  if (/hotel\s+taipei\s+city/i.test(q)) s = '台北市區飯店';
  if (/midtown\s+richardson/i.test(q)) s = '台北德立莊飯店 (Midtown Richardson)';
  if (/food\s+market/i.test(q)) s = s.replace(/菜市場/g, '美食市集／夜市');
  s = s
    .replace(/台灣觀光局|臺灣觀光局/g, '台灣觀光署')
    .replace(/台北輕軌/g, '台北捷運')
    .replace(/旅行適配器|適配器/g, '旅行轉接頭')
    .replace(/送餐應用/g, '美食外送 App')
    .replace(/酒店/g, '飯店')
    .replace(/攻略指南/g, '攻略');
  return s.trim();
}

async function fetchGoogleSuggestAll(opts = {}) {
  const force = Boolean(opts.force);
  const now = Date.now();
  if (!force && upstreamCache.suggest.data && now < upstreamCache.suggest.expireAt) {
    return upstreamCache.suggest.data;
  }
  if (upstreamCache.suggest.inFlight) return upstreamCache.suggest.inFlight;

  const translateFn = typeof opts.translateTexts === 'function' ? opts.translateTexts : intelConfig.translateTexts;

  const task = (async () => {
    const jobs = [];
    for (const market of GOOGLE_SUGGEST_QUERIES) {
      for (const [cat, seed] of Object.entries(market.seeds)) {
        jobs.push({ market, cat, seed });
      }
    }

    const settled = await Promise.allSettled(
      jobs.map(async (job) => {
        const url =
          `https://suggestqueries.google.com/complete/search?client=firefox` +
          `&hl=${encodeURIComponent(job.market.hl)}&gl=${encodeURIComponent(job.market.gl)}&q=${encodeURIComponent(job.seed)}`;
        const res = await safeFetch(url, {
          timeoutMs: 6500,
          headers: { Accept: 'application/json,text/plain,*/*' },
          isDisallowedRedirectHost: opts.isDisallowedRedirectHost
        });
        if (!res.ok) throw new Error(`Google Suggest HTTP ${res.status}`);
        const data = res.json();
        const rawSuggestions = Array.isArray(data) && Array.isArray(data[1]) ? data[1] : [];
        const seedNorm = job.seed.trim().toLowerCase();
        const picked = [];
        const seen = new Set();
        const NON_TW_HOMONYM_RE = /(ลพบุรี|ชลบุรี|พัทยา|เชียงใหม่|ภูเก็ต|วงเวียน|หาดใหญ่|กรุงเทพ|ชั้น\s*\d|สมุทรปราการ|\blopburi\b|\bpattaya\b|\bbangkok\b|\bhat\s*yai\b|\bphuket\b|\bchiang\s*mai\b|\bsingapore\b|鬼|老鼠|靈異|大陸)/i;
        for (const s of rawSuggestions) {
          const clean = String(s || '').trim();
          const low = clean.toLowerCase();
          if (!clean || low === seedNorm || seen.has(low) || NON_TW_HOMONYM_RE.test(clean)) continue;
          // 過濾過長之 AI 聊天提示句（如 >42 字元或以 "recommend " 開頭）
          if (clean.length > 42 || /^recommend\s+/i.test(clean)) continue;
          seen.add(low);
          picked.push(clean);
          if (picked.length >= 4) break;
        }
        return { marketCode: job.market.countryCode, cat: job.cat, queries: picked };
      })
    );

    const byMarket = new Map();
    for (const m of GOOGLE_SUGGEST_QUERIES) {
      byMarket.set(m.countryCode, {
        countryCode: m.countryCode,
        countryName: m.countryName,
        flag: m.flag,
        lang: m.lang,
        categories: { travel: [], food: [], stay: [] }
      });
    }

    let okCount = 0;

    for (const r of settled) {
      if (r.status !== 'fulfilled') continue;
      okCount += 1;
      const { marketCode, cat, queries } = r.value;
      const entry = byMarket.get(marketCode);
      if (!entry) continue;
      for (const q of queries) {
        entry.categories[cat].push({ query: q, zh: '' });
      }
    }

    // 依各市場原語系平行批次翻譯成繁體中文（台灣），顯式傳入 sourceLang 確保日文純漢字熱詞亦正確轉換
    if (typeof translateFn === 'function') {
      await Promise.allSettled(
        Array.from(byMarket.values()).map(async (entry) => {
          const refs = [
            ...entry.categories.travel,
            ...entry.categories.food,
            ...entry.categories.stay
          ];
          if (refs.length === 0) return;
          try {
            const transRes = await translateFn(
              refs.map((x) => x.query),
              { targetLang: 'zh-TW', sourceLang: entry.lang }
            );
            const arr = Array.isArray(transRes?.translations) ? transRes.translations : [];
            for (let j = 0; j < refs.length; j += 1) {
              if (arr[j]) {
                refs[j].zh = polishSuggestZh(arr[j], refs[j].query);
              }
            }
          } catch (_) {
            // 單一語系翻譯失敗不影響原始真實熱詞輸出
          }
        })
      );
    }

    const items = Array.from(byMarket.values());
    const result = { ok: okCount > 0, items };
    if (okCount > 0) {
      upstreamCache.suggest.data = result;
      upstreamCache.suggest.expireAt = Date.now() + SEARCH_TTL_MS;
    } else if (upstreamCache.suggest.data) {
      return { ...upstreamCache.suggest.data, stale: true };
    }
    return result;
  })().finally(() => {
    upstreamCache.suggest.inFlight = null;
  });

  upstreamCache.suggest.inFlight = task;
  return task;
}

// ---------- Wikimedia Pageviews REST API（14 指標條目 × 8 語近 14 日） ----------

const WIKI_TREND_ARTICLES = [
  {
    id: 'jiufen',
    name: '九份老街',
    category: 'scenic',
    titles: { en: 'Jiufen', ja: '九份', ko: '지우펀', th: 'จิ่วเฟิ่น', vi: 'Cửu_Phần', id: 'Jiufen', fr: 'Jiufen', de: 'Jiufen' }
  },
  {
    id: 'taipei-101',
    name: '台北101',
    category: 'scenic',
    titles: { en: 'Taipei_101', ja: '台北101', ko: '타이베이_101', th: 'ไทเป_101', vi: 'Đài_Bắc_101', id: 'Taipei_101', fr: 'Taipei_101', de: 'Taipei_101' }
  },
  {
    id: 'ximending',
    name: '西門町',
    category: 'stay',
    titles: { en: 'Ximending', ja: '西門町', ko: '시먼딩', th: 'ซีเหมินติง', vi: 'Tây_Môn_Đình', id: 'Ximending', fr: 'Ximending' }
  },
  {
    id: 'shilin-night-market',
    name: '士林夜市',
    category: 'food',
    titles: { en: 'Shilin_Night_Market', ja: '士林夜市', ko: '스린_야시장', th: 'ตลาดกลางคืนซื่อหลิน', vi: 'Chợ_đêm_Sĩ_Lâm', id: 'Pasar_Malam_Shilin', fr: 'Marché_de_nuit_de_Shilin' }
  },
  {
    id: 'sun-moon-lake',
    name: '日月潭',
    category: 'scenic',
    titles: { en: 'Sun_Moon_Lake', ja: '日月潭', ko: '르웨탄', th: 'ทะเลสาบสุริยันจันทรา', vi: 'Hồ_Nhật_Nguyệt', id: 'Danau_Matahari_Bulan', fr: 'Lac_du_Soleil_et_de_la_Lune', de: 'Sonne-Mond-See' }
  },
  {
    id: 'din-tai-fung',
    name: '鼎泰豐小籠包',
    category: 'food',
    titles: { en: 'Din_Tai_Fung', ja: '鼎泰豊', ko: '딘타이펑', th: 'ติ่นไท่ฟง', vi: 'Đỉnh_Thái_Phong', id: 'Din_Tai_Fung', fr: 'Din_Tai_Fung', de: 'Din_Tai_Fung' }
  },
  {
    id: 'beef-noodle-soup',
    name: '台灣牛肉麵',
    category: 'food',
    titles: { en: 'Beef_noodle_soup', ja: '牛肉麺', ko: '우육면', th: 'ก๋วยเตี๋ยวเนื้อ', vi: 'Mì_bò' }
  },
  {
    id: 'taoyuan-airport-mrt',
    name: '桃園機場捷運',
    category: 'transit',
    titles: { en: 'Taoyuan_Airport_MRT', ja: '桃園機場捷運', ko: '타오위안_공항_첩운', th: 'รถไฟฟ้าสายท่าอากาศยานเถาหยวน', vi: 'Tàu_điện_ngầm_Sân_bay_Đào_Viên' }
  },
  {
    id: 'raohe-night-market',
    name: '饒河街夜市',
    category: 'food',
    titles: { en: 'Raohe_Street_Night_Market', ja: '饒河街観光夜市', ko: '라오허제_야시장', th: 'ตลาดกลางคืนเหราเหอ', vi: 'Chợ_đêm_Nhiễu_Hà' }
  },
  {
    id: 'tamsui',
    name: '淡水老街',
    category: 'scenic',
    titles: { en: 'Tamsui_District', ja: '淡水区', ko: '단수이구', th: 'เขตตั้นสุ่ย', vi: 'Đạm_Thủy', fr: 'Tamsui', de: 'Tamsui' }
  },
  {
    id: 'beitou',
    name: '北投溫泉',
    category: 'stay',
    titles: { en: 'Beitou_District', ja: '北投区', ko: '베이터우구', th: 'เขตเป่ย์โถว', vi: 'Bắc_Đầu', fr: 'District_de_Beitou' }
  },
  {
    id: 'alishan',
    name: '阿里山',
    category: 'scenic',
    titles: { en: 'Alishan_National_Scenic_Area', ja: '阿里山国家風景区', ko: '아리산_국가풍경구', vi: 'A_Lý_Sơn', fr: 'Alishan', de: 'Alishan' }
  },
  {
    id: 'kaohsiung',
    name: '高雄港灣',
    category: 'scenic',
    titles: { en: 'Kaohsiung', ja: '高雄市', ko: '가오슝시', th: 'เกาสฺยง', vi: 'Cao_Hùng', id: 'Kaohsiung', fr: 'Kaohsiung', de: 'Kaohsiung' }
  },
  {
    id: 'taichung',
    name: '台中觀光圈',
    category: 'scenic',
    titles: { en: 'Taichung', ja: '台中市', ko: '타이중시', th: 'ไถจง', vi: 'Đài_Trung', id: 'Taichung', fr: 'Taichung', de: 'Taichung' }
  }
];

const WIKI_LANG_INFO = {
  ja: { code: 'ja', flag: '🇯🇵', label: '日語' },
  en: { code: 'en', flag: '🇺🇸', label: '英語' },
  ko: { code: 'ko', flag: '🇰🇷', label: '韓語' },
  th: { code: 'th', flag: '🇹🇭', label: '泰語' },
  vi: { code: 'vi', flag: '🇻🇳', label: '越南語' },
  id: { code: 'id', flag: '🇮🇩', label: '印尼語' },
  fr: { code: 'fr', flag: '🇫🇷', label: '法語' },
  de: { code: 'de', flag: '🇩🇪', label: '德語' }
};

function formatUtcYyyyMmDd(dateObj) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${dateObj.getUTCFullYear()}${pad(dateObj.getUTCMonth() + 1)}${pad(dateObj.getUTCDate())}`;
}

async function fetchWikimediaTrends(opts = {}) {
  const force = Boolean(opts.force);
  const now = Date.now();
  if (!force && upstreamCache.wiki.data && now < upstreamCache.wiki.expireAt) {
    return upstreamCache.wiki.data;
  }
  if (upstreamCache.wiki.inFlight) return upstreamCache.wiki.inFlight;

  const task = (async () => {
    // Wikimedia 瀏覽量通常隔日 02:00 UTC 結算完畢，以昨日往回推 14 天做前 7 天 vs 近 7 天最穩定
    const endDate = new Date(Date.now() - 24 * 3600 * 1000);
    const startDate = new Date(endDate.getTime() - 13 * 24 * 3600 * 1000);
    const startStr = formatUtcYyyyMmDd(startDate);
    const endStr = formatUtcYyyyMmDd(endDate);

    const reqJobs = [];
    for (const art of WIKI_TREND_ARTICLES) {
      for (const [lang, title] of Object.entries(art.titles)) {
        if (!title) continue;
        reqJobs.push({ artId: art.id, lang, title });
      }
    }

    const statsByArt = new Map();
    for (const art of WIKI_TREND_ARTICLES) {
      statsByArt.set(art.id, {
        id: art.id,
        name: art.name,
        category: art.category,
        recent7: 0,
        prev7: 0,
        byLang: { ja: 0, en: 0, ko: 0, th: 0, vi: 0, id: 0, fr: 0, de: 0 }
      });
    }

    let okCount = 0;
    const CONCURRENCY = 25;
    for (let i = 0; i < reqJobs.length; i += CONCURRENCY) {
      const batch = reqJobs.slice(i, i + CONCURRENCY);
      const settled = await Promise.allSettled(
        batch.map(async (job) => {
          const url =
            `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/` +
            `${job.lang}.wikipedia.org/all-access/user/${encodeURIComponent(job.title)}/daily/${startStr}/${endStr}`;
          const res = await safeFetch(url, {
            timeoutMs: 5000,
            headers: {
              'User-Agent': WIKIMEDIA_UA,
              Accept: 'application/json'
            },
            isDisallowedRedirectHost: opts.isDisallowedRedirectHost
          });
          if (!res.ok) return { job, items: null };
          const data = res.json();
          return { job, items: Array.isArray(data?.items) ? data.items : null };
        })
      );

      for (const r of settled) {
        if (r.status !== 'fulfilled' || !r.value.items) continue;
        const { job, items } = r.value;
        if (items.length === 0) continue;
        okCount += 1;

        const sorted = [...items].sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
        const recentSlice = sorted.slice(-7);
        const prevSlice = sorted.slice(0, Math.max(0, sorted.length - 7)).slice(-7);

        const recentSum = recentSlice.reduce((acc, it) => acc + (Number(it.views) || 0), 0);
        const prevSum = prevSlice.reduce((acc, it) => acc + (Number(it.views) || 0), 0);

        const bucket = statsByArt.get(job.artId);
        if (!bucket) continue;
        bucket.recent7 += recentSum;
        bucket.prev7 += prevSum;
        bucket.byLang[job.lang] = recentSum;
      }
    }

    const trends = Array.from(statsByArt.values())
      .filter((b) => b.recent7 > 0)
      .map((b) => {
        const growthPct = b.prev7 > 0
          ? Math.round(((b.recent7 - b.prev7) / b.prev7) * 1000) / 10
          : 0;
        const topEntry = Object.entries(b.byLang).sort((a, c) => c[1] - a[1])[0] || ['en', 0];
        const topLang = WIKI_LANG_INFO[topEntry[0]] || WIKI_LANG_INFO.en;
        return {
          id: b.id,
          name: b.name,
          category: b.category,
          total7dViews: b.recent7,
          growthPct,
          byLang: b.byLang,
          topLang
        };
      })
      .sort((a, b) => b.total7dViews - a.total7dViews);

    const result = { ok: okCount > 0 && trends.length > 0, items: trends };
    if (result.ok) {
      upstreamCache.wiki.data = result;
      upstreamCache.wiki.expireAt = Date.now() + SEARCH_TTL_MS;
    } else if (upstreamCache.wiki.data) {
      return { ...upstreamCache.wiki.data, stale: true };
    }
    return result;
  })().finally(() => {
    upstreamCache.wiki.inFlight = null;
  });

  upstreamCache.wiki.inFlight = task;
  return task;
}

// ---------- Nager.Date 全球 12 大客源國「未來 60 天連假湧台預警雷達」 ----------

const INBOUND_HOLIDAY_MARKETS = [
  { cc: 'JP', name: '日本', flag: '🇯🇵', weight: '核心短線', fav: '九份／台北101／永康街／台南' },
  { cc: 'KR', name: '韓國', flag: '🇰🇷', weight: '核心短線', fav: '西門町／九份十分／野柳／北投' },
  { cc: 'HK', name: '香港', flag: '🇭🇰', weight: '核心短線', fav: '西門町／中山南西／台中／墾丁' },
  { cc: 'SG', name: '新加坡', flag: '🇸🇬', weight: '高消費主力', fav: '逢甲／阿里山／清境／西門町' },
  { cc: 'PH', name: '菲律賓', flag: '🇵🇭', weight: '免簽高成長', fav: '台北101／中正紀念堂／陽明山／小菲律賓' },
  { cc: 'ID', name: '印尼', flag: '🇮🇩', weight: '第一大外僑國', fav: '台北車站／西門町／清真美食／淡水' },
  { cc: 'VN', name: '越南', flag: '🇻🇳', weight: '第二大外僑國', fav: '台北101／日月潭／阿里山／高雄' },
  { cc: 'US', name: '美國', flag: '🇺🇸', weight: '長程高消費', fav: '饒河夜市／象山／太魯閣／日月潭' },
  { cc: 'CA', name: '加拿大', flag: '🇨🇦', weight: '長程探親旅遊', fav: '台北／花蓮／台南／日月潭' },
  { cc: 'AU', name: '澳洲', flag: '🇦🇺', weight: '南半球避冬客', fav: '信義／花東衝浪／太魯閣／墾丁' },
  { cc: 'GB', name: '英國', flag: '🇬🇧', weight: '歐洲主力', fav: '大安信義／九份／故宮／台南' },
  { cc: 'DE', name: '德國', flag: '🇩🇪', weight: '歐洲深度旅人', fav: '單車環島／太魯閣／阿里山／日月潭' },
  { cc: 'FR', name: '法國', flag: '🇫🇷', weight: '歐洲文化旅人', fav: '師大永康／台南古蹟／九份／高美' }
];

async function fetchInboundHolidaysRadar(opts = {}) {
  const force = Boolean(opts.force);
  const now = Date.now();
  if (!force && upstreamCache.holidays.data && now < upstreamCache.holidays.expireAt) {
    return upstreamCache.holidays.data;
  }
  if (upstreamCache.holidays.inFlight) return upstreamCache.holidays.inFlight;

  const task = (async () => {
    const twNow = new Date(Date.now() + 8 * 3600 * 1000);
    const todayUtcMs = Date.UTC(twNow.getUTCFullYear(), twNow.getUTCMonth(), twNow.getUTCDate());
    const maxWindowDays = 65;

    const settled = await Promise.allSettled(
      INBOUND_HOLIDAY_MARKETS.map(async (m) => {
        const url = `https://date.nager.at/api/v3/NextPublicHolidays/${m.cc}`;
        const res = await safeFetch(url, {
          timeoutMs: 6000,
          headers: { Accept: 'application/json' },
          isDisallowedRedirectHost: opts.isDisallowedRedirectHost
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const list = res.json();
        if (!Array.isArray(list)) return [];
        const out = [];
        for (const h of list) {
          if (!h || !h.date) continue;
          const parts = String(h.date).split('-').map((x) => parseInt(x, 10));
          if (parts.length !== 3 || parts.some((x) => !Number.isFinite(x))) continue;
          const hMs = Date.UTC(parts[0], parts[1] - 1, parts[2]);
          const daysAway = Math.round((hMs - todayUtcMs) / 86400000);
          if (daysAway < 0 || daysAway > maxWindowDays) continue;
          const dow = new Date(hMs).getUTCDay(); // 0=日,1=一,5=五,6=六
          const isLongWeekend = dow === 1 || dow === 5 || dow === 4 || dow === 2;
          const dowLabel = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'][dow] || '';
          const isShortHaul = ['JP', 'KR', 'HK', 'SG', 'PH', 'ID', 'VN'].includes(m.cc);
          const impactLevel = (daysAway <= 14 && isShortHaul) || (isShortHaul && isLongWeekend)
            ? 'high'
            : (isShortHaul || isLongWeekend ? 'medium' : 'watch');
          out.push({
            date: h.date,
            dowLabel,
            daysAway,
            countryCode: m.cc,
            countryName: m.name,
            flag: m.flag,
            marketWeight: m.weight,
            favSpots: m.fav,
            name: String(h.name || ''),
            localName: String(h.localName || h.name || ''),
            isLongWeekend,
            impactLevel,
            impactLabel: impactLevel === 'high' ? '🔥 高峰湧台預警' : (impactLevel === 'medium' ? '⚡ 連假出遊增溫' : '📅 觀察窗')
          });
        }
        return out;
      })
    );

    const flat = [];
    let okMarkets = 0;
    for (const r of settled) {
      if (r.status === 'fulfilled') {
        okMarkets += 1;
        flat.push(...r.value);
      }
    }

    // 依日期由近到遠排序，相同日期與國家去重
    const seen = new Set();
    const deduped = [];
    flat.sort((a, b) => (a.daysAway - b.daysAway) || (a.impactLevel === 'high' ? -1 : 1));
    for (const item of flat) {
      const k = `${item.date}:${item.countryCode}`;
      if (seen.has(k)) continue;
      seen.add(k);
      deduped.push(item);
      if (deduped.length >= 16) break;
    }

    const result = { ok: okMarkets > 0, okMarkets, items: deduped };
    if (okMarkets > 0) {
      upstreamCache.holidays.data = result;
      upstreamCache.holidays.expireAt = Date.now() + HOLIDAYS_TTL_MS;
    } else if (upstreamCache.holidays.data) {
      return { ...upstreamCache.holidays.data, stale: true };
    }
    return result;
  })().finally(() => {
    upstreamCache.holidays.inFlight = null;
  });

  upstreamCache.holidays.inFlight = task;
  return task;
}

async function fetchSearchDemand(opts = {}) {
  const [suggestRes, wikiRes, holRes] = await Promise.allSettled([
    fetchGoogleSuggestAll(opts),
    fetchWikimediaTrends(opts),
    fetchInboundHolidaysRadar(opts)
  ]);

  const suggestOk = suggestRes.status === 'fulfilled' && suggestRes.value && suggestRes.value.ok;
  const wikiOk = wikiRes.status === 'fulfilled' && wikiRes.value && wikiRes.value.ok;
  const holOk = holRes.status === 'fulfilled' && holRes.value && holRes.value.ok;

  return {
    ok: Boolean(suggestOk || wikiOk || holOk),
    googleSuggest: suggestRes.status === 'fulfilled' && Array.isArray(suggestRes.value?.items) ? suggestRes.value.items : [],
    wikiTrends: wikiRes.status === 'fulfilled' && Array.isArray(wikiRes.value?.items) ? wikiRes.value.items : [],
    upcomingHolidays: holRes.status === 'fulfilled' && Array.isArray(holRes.value?.items) ? holRes.value.items : [],
    basis: '真實抓取 Google 8 國即時搜尋建議 (JP/KR/EN/TH/VN/HK/SG/ID)、8 語維基近 7 日閱讀成長率與 Nager.Date 12 國未來 60 天連假預警'
  };
}

// ============================================================================
// 五、北部車站分時國別推算、住宿/飲食即時加權與此刻/下一步推演引擎
// ============================================================================

function computeFlightGroupBoosts(flights) {
  const boosts = { JP: 0, KR: 0, HK: 0, US_EU: 0, TH: 0, VN: 0, SG_MY: 0 };
  if (!flights || !flights.ok || !Array.isArray(flights.byCountry)) {
    return { boosts, totalFlights: 0 };
  }
  let totalFlights = 0;
  for (const row of flights.byCountry) {
    const meta = COUNTRY_META[row.code] || COUNTRY_META.OTHER;
    const grp = meta.group;
    const weight = (Number(row.inbound || 0) * 1.4) + (Number(row.outbound || 0) * 0.8);
    totalFlights += Number(row.total || 0);
    if (grp && boosts[grp] !== undefined) {
      boosts[grp] += weight;
    }
  }
  for (const k of Object.keys(boosts)) {
    boosts[k] = Math.min(18, Math.round(boosts[k] * 2.2));
  }
  return { boosts, totalFlights };
}

function buildNorthernHub(flights, weather, posts, spots, activeSlot, nowMs = Date.now()) {
  const safePosts = Array.isArray(posts) ? posts : [];
  const ops = getTaiwanTransitOps(nowMs);
  const spotPostCounts = new Map();
  for (const p of safePosts) {
    for (const sid of Array.isArray(p.spots) ? p.spots : []) {
      spotPostCounts.set(sid, (spotPostCounts.get(sid) || 0) + 1);
    }
  }

  const { boosts: countryFlightBoosts, totalFlights } = computeFlightGroupBoosts(flights);
  const globalAirportBoost = flights && flights.ok ? Math.min(18, Math.round(totalFlights * 0.45)) : 0;
  const isRainy = Boolean(weather && weather.isRainy);

  const stations = NORTH_STATIONS.map((st) => {
    let livePostCount = 0;
    for (const sid of st.nearbySpots || []) {
      livePostCount += spotPostCounts.get(sid) || 0;
    }

    // 判斷該車站所屬軌道系統此刻是否處於深夜停駛時段（含機捷、高鐵、北捷、台鐵／平溪公車）
    const isAirportMrtStation = st.systemType === 'airport_mrt';
    const isThsrStation = st.id === 'st-a18' || st.systemType === 'hsr' || st.systemType === 'hsr_hub';
    const isMrtStation = st.systemType === 'mrt' || st.systemType === 'hub';
    const isTraStation = st.systemType === 'tra' || st.systemType === 'tra_bus';
    let isRailOpenNow = true;
    let railStatusLabel = '';
    if (isAirportMrtStation && !ops.airportMrtOpen) {
      isRailOpenNow = false;
      railStatusLabel = '🌙 機捷已收班（05:57 首班 ‧ 24H 客運接駁）';
    } else if (isThsrStation && (!ops.thsrOpen || !ops.airportMrtOpen)) {
      isRailOpenNow = false;
      railStatusLabel = '🌙 高鐵＆機捷已收班（南下 06:49 首班）';
    } else if (isMrtStation && !ops.taipeiMrtOpen) {
      isRailOpenNow = false;
      railStatusLabel = '🌙 捷運已收班（06:00 首班）';
    } else if (isTraStation && !ops.traOpen) {
      isRailOpenNow = false;
      railStatusLabel = '🌙 台鐵／山城公車已收班（05:30 首班）';
    }

    // 機場與 A1/A18 樞紐受即時雷達航班波段直接驅動；但若深夜軌道已停駛則不對軌道站強行加權
    let weightedCountryFlightBoost = 0;
    for (const topC of st.topCountries.slice(0, 3)) {
      weightedCountryFlightBoost += countryFlightBoosts[topC] || 0;
    }
    const avgCountryBoost = Math.round(weightedCountryFlightBoost / Math.max(1, Math.min(3, st.topCountries.length)));

    const rawLiveFlightBoost = st.isAirportHub
      ? Math.min(20, Math.round(globalAirportBoost * 0.75 + avgCountryBoost * 0.45))
      : Math.min(14, Math.round(avgCountryBoost * 0.6));
    const liveFlightBoost = isRailOpenNow ? rawLiveFlightBoost : 0;

    const postBoost = Math.min(10, livePostCount * 2);
    const weatherDelta = isRainy ? (st.outdoorSensitive ? -9 : 5) : 0;

    const slotScores = {};
    for (const slot of TIME_SLOTS) {
      const base = st.baseSlotScores[slot.id] || 50;
      const isCurrent = slot.id === activeSlot;
      const dynamicDelta = (isCurrent ? liveFlightBoost : Math.round(rawLiveFlightBoost * 0.35)) + postBoost + (isCurrent ? weatherDelta : 0);
      let sc = clamp(Math.round(base + dynamicDelta), 8, 100);
      if (isCurrent && !isRailOpenNow) {
        // 深夜軌道停駛時壓低軌道月台分數（機場航廈保留客運／計程車基本活動度，A18／一般捷運降至休眠水位）
        sc = isAirportMrtStation ? Math.min(sc, 42) : Math.min(sc, 28);
      }
      slotScores[slot.id] = sc;
    }

    const countrySlotScores = {};
    for (const grp of STATION_COUNTRY_GROUPS) {
      const aff = (st.countryAffinity && st.countryAffinity[grp]) || 0.92;
      const cMod = COUNTRY_SLOT_MOD[grp] || {};
      const cFlight = countryFlightBoosts[grp] || 0;
      countrySlotScores[grp] = {};
      for (const slot of TIME_SLOTS) {
        const base = st.baseSlotScores[slot.id] || 50;
        const mod = cMod[slot.id] || 1.0;
        const isCurrent = slot.id === activeSlot;
        const liveDelta = (isCurrent ? (isRailOpenNow ? Math.round(cFlight * (st.isAirportHub ? 0.9 : 0.55)) : 0) : Math.round(cFlight * 0.2)) +
          Math.round(postBoost * 0.6) + (isCurrent ? weatherDelta : 0);
        let csc = clamp(Math.round(base * aff * mod + liveDelta), 6, 100);
        if (isCurrent && !isRailOpenNow) {
          csc = isAirportMrtStation ? Math.min(csc, 42) : Math.min(csc, 28);
        }
        countrySlotScores[grp][slot.id] = csc;
      }
    }

    // 依據當前時段與即時航班回灌，動態微調 topCountries 排序
    const rankedCountries = [...STATION_COUNTRY_GROUPS]
      .sort((a, b) => (countrySlotScores[b][activeSlot] || 0) - (countrySlotScores[a][activeSlot] || 0))
      .slice(0, 4);

    return {
      id: st.id,
      name: st.name,
      enName: st.enName,
      city: st.city,
      system: st.system,
      systemType: st.systemType,
      lat: st.lat,
      lon: st.lon,
      isRailOpenNow,
      railStatusLabel,
      liveFlightBoost,
      livePostCount,
      slotScores,
      countrySlotScores,
      topCountries: rankedCountries,
      nearbySpots: st.nearbySpots,
      keyRoutes: st.keyRoutes,
      typicalReason: st.typicalReason,
      camKeywords: st.camKeywords
    };
  });

  return {
    basis: '結合即時 TPE/TSA/KHH 航班國別波段、台灣軌道真實營運時段（23:35–05:55 自動辨識收班）、北部景點打卡與分時權重推算',
    timeSlots: TIME_SLOTS,
    stations,
    mobilityRoutes: NORTH_MOBILITY_ROUTES
  };
}

function enrichStayZones(posts, spots) {
  const safePosts = Array.isArray(posts) ? posts : [];
  const spotMap = new Map((Array.isArray(spots) ? spots : []).map((s) => [s.id, s]));

  return STAY_ZONES.map((z) => {
    let postCount = 0;
    for (const p of safePosts) {
      const pSpots = Array.isArray(p.spots) ? p.spots : [];
      const spotHit = z.spotIds.some((sid) => pSpots.includes(sid));
      const textLower = `${p.title || ''} ${p.text || ''}`.toLowerCase();
      const kwHit = z.keywords.some((kw) => textLower.includes(kw.toLowerCase()));
      const isStayBoost = p.category === 'stay';
      if (spotHit || (kwHit && (isStayBoost || p.isForeign))) {
        postCount += 1;
      }
    }
    let spotHeatAvg = 0;
    if (z.spotIds.length > 0) {
      const heats = z.spotIds.map((sid) => Number(spotMap.get(sid)?.heatScore || 0));
      spotHeatAvg = heats.reduce((a, b) => a + b, 0) / heats.length;
    }
    const heatScore = clamp(Math.round(z.baseHeat * 0.85 + Math.min(14, postCount * 2.5) + spotHeatAvg * 0.08), 55, 100);

    return {
      id: z.id,
      name: z.name,
      enName: z.enName,
      city: z.city,
      region: z.region,
      lat: z.lat,
      lon: z.lon,
      airportTransit: z.airportTransit,
      nearestStation: z.nearestStation,
      priceTier: z.priceTier,
      topCountries: z.topCountries,
      heatScore,
      postCount,
      highlights: z.highlights,
      googleMapsQuery: z.googleMapsQuery,
      bookingQuery: z.bookingQuery,
      spotIds: z.spotIds
    };
  }).sort((a, b) => (b.heatScore - a.heatScore) || (b.postCount - a.postCount));
}

function enrichFoodHotspots(posts, spots) {
  const safePosts = Array.isArray(posts) ? posts : [];
  const spotMap = new Map((Array.isArray(spots) ? spots : []).map((s) => [s.id, s]));

  return FOOD_HOTSPOTS.map((f) => {
    let postCount = 0;
    for (const p of safePosts) {
      const pSpots = Array.isArray(p.spots) ? p.spots : [];
      const spotHit = f.spotIds.some((sid) => pSpots.includes(sid));
      const textLower = `${p.title || ''} ${p.text || ''}`.toLowerCase();
      const kwHit = f.keywords.some((kw) => textLower.includes(kw.toLowerCase()));
      if (kwHit || (spotHit && (p.category === 'food' || f.category.includes('夜市')))) {
        postCount += 1;
      }
    }
    let spotHeatAvg = 0;
    if (f.spotIds.length > 0) {
      const heats = f.spotIds.map((sid) => Number(spotMap.get(sid)?.heatScore || 0));
      spotHeatAvg = heats.reduce((a, b) => a + b, 0) / heats.length;
    }
    const heatScore = clamp(Math.round(f.baseHeat * 0.85 + Math.min(15, postCount * 3) + spotHeatAvg * 0.08), 58, 100);

    return {
      id: f.id,
      name: f.name,
      enName: f.enName,
      city: f.city,
      region: f.region,
      category: f.category,
      lat: f.lat,
      lon: f.lon,
      nearestStation: f.nearestStation,
      peakHours: f.peakHours,
      topCountries: f.topCountries,
      mustEats: f.mustEats,
      heatScore,
      postCount,
      googleMapsQuery: f.googleMapsQuery,
      spotIds: f.spotIds
    };
  }).sort((a, b) => (b.heatScore - a.heatScore) || (b.postCount - a.postCount));
}

function formatFlightBriefLine(f, dir) {
  if (!f) return '';
  const verb = dir === 'in' ? '落地' : '起飛';
  const est = f.estimatedTime || f.scheduledTime || '';
  const sched = f.scheduledTime || '';
  const timePart = est && sched && est !== sched
    ? `${verb} ${est}（表定 ${sched}）`
    : (est ? `${verb} ${est}` : f.statusText || '');
  const loc = dir === 'in' ? `${f.originName || f.remoteName || f.originIata}→${f.destIata || f.twAirport}` : `${f.originIata || f.twAirport}→${f.destName || f.remoteName || f.destIata}`;
  const gatePart = [f.terminal, f.gate ? `${f.gate}門` : ''].filter(Boolean).join(' ');
  return `${f.flag || '✈️'} ${f.airline} ${f.flightNo}（${loc}${gatePart ? ` ${gatePart}` : ''}，${timePart}）`;
}

function buildNowAndNext({ taiwanHour, activeSlot, weather, flights, searchDemand, posts, spots, northernHub, nowMs = Date.now() }) {
  const happeningNow = [];
  const nextSteps = [];

  // 1. 即時航班入境與出境卡片（融合官方表定／預估起降時刻與空中雷達）
  const topFlightCountries = (flights?.byCountry || []).filter((c) => c.code !== 'OTHER').slice(0, 3);
  const topFlightCodes = topFlightCountries.map((c) => c.code);
  const topFlightLabel = topFlightCountries.map((c) => `${c.flag}${c.name}`).join('、') || '多國航班';
  const flightTimeline = Array.isArray(flights?.upcomingTimeline) ? flights.upcomingTimeline.slice(0, 10) : [];

  if (flights && flights.ok && (flights.inboundCount > 0 || flights.outboundCount > 0)) {
    const nextIn = flightTimeline.find((f) => f.dir === 'in' && Number(f.effectiveMs || 0) >= nowMs - 15 * 60000)
      || (flights.inboundList || []).find((f) => Number(f.effectiveMs || 0) >= nowMs - 15 * 60000)
      || (flights.inboundList || [])[0];
    const nextOut = flightTimeline.find((f) => f.dir === 'out' && Number(f.effectiveMs || 0) >= nowMs - 15 * 60000)
      || (flights.outboundList || []).find((f) => Number(f.effectiveMs || 0) >= nowMs - 15 * 60000)
      || (flights.outboundList || [])[0];
    const parts = [];
    if (nextIn) parts.push(`最快進場：${formatFlightBriefLine(nextIn, 'in')}`);
    if (nextOut) parts.push(`最近起飛：${formatFlightBriefLine(nextOut, 'out')}`);
    happeningNow.push({
      icon: '✈️',
      tag: '即時航班起降',
      title: `全台 4 機場即時入境 ${flights.inboundCount} 班 ／ 出境 ${flights.outboundCount} 班`,
      detail: `主力客源為${topFlightLabel}。${parts.join('；') || '桃園／小港官方班表與空域雷達同步監控中'}。`,
      countries: topFlightCodes.length > 0 ? topFlightCodes : ['JP', 'HK']
    });
  } else {
    happeningNow.push({
      icon: '✈️',
      tag: '全台機場動態',
      title: '桃園 TPE ／ 松山 TSA ／ 高雄 KHH ／ 台中 RMQ 同步監測中',
      detail: '即時空域目前處於航班低峰或班表更新中，已同步監控機捷與市區觀光動線。',
      countries: ['JP', 'KR', 'HK']
    });
  }

  // 2. 台北即時天氣與動線影響
  if (weather && weather.ok) {
    happeningNow.push({
      icon: weather.icon || (weather.isRainy ? '🌧️' : (taiwanHour >= 18 || taiwanHour < 6 ? '🌙' : '☀️')),
      tag: '台北即時天氣',
      title: `台北 ${weather.tempC !== null ? `${weather.tempC}°C` : '--'} · ${weather.conditionLabel}${weather.rainProb !== null ? `（降雨機率 ${weather.rainProb}%）` : ''}`,
      detail: weather.indoorShiftHint,
      countries: ['JP', 'KR', 'US_EU', 'HK']
    });
  }

  // 3. 社群實拍最熱景點 / 美食話題
  const activeSpots = (Array.isArray(spots) ? spots : []).filter((s) => s.postCount > 0).slice(0, 3);
  const foodPostsCount = (Array.isArray(posts) ? posts : []).filter((p) => p.category === 'food').length;
  if (activeSpots.length > 0) {
    const spotNames = activeSpots.map((s) => s.name).join('、');
    happeningNow.push({
      icon: '📸',
      tag: '真實社群熱點',
      title: `近期外籍實拍最集中：${spotNames}`,
      detail: `本波旅遊純化動態收錄 ${Array.isArray(posts) ? posts.length : 0} 則真實打卡與討論（含 ${foodPostsCount} 則美食夜市分享），以北部地標與老街夜市互動度最高。`,
      countries: ['JP', 'KR', 'US_EU', 'TH']
    });
  }

  // 4. 維基近 7 日成長趨勢領跑條目
  const wikiTrends = Array.isArray(searchDemand?.wikiTrends) ? searchDemand.wikiTrends : [];
  if (wikiTrends.length > 0) {
    const fastest = [...wikiTrends].sort((a, b) => b.growthPct - a.growthPct)[0];
    const hottest = wikiTrends[0];
    happeningNow.push({
      icon: '🔎',
      tag: '跨國搜尋脈動',
      title: `維基八語近 7 日焦點：${hottest.name}（${hottest.total7dViews.toLocaleString('en-US')} 次瀏覽）`,
      detail:
        fastest && fastest.growthPct > 0
          ? `成長動能最強為「${fastest.name}」（週增 +${fastest.growthPct}%），主要查詢語系涵蓋${hottest.topLang?.label || '英語'}與日韓旅客。`
          : `近 7 日八語維基關注度集中在${wikiTrends.slice(0, 3).map((w) => w.name).join('、')}。`,
      countries: ['JP', 'US_EU', 'KR', 'TH']
    });
  }

  // ---------------- Next Steps（未來 1–4 小時推演，融合具體起降時間與軌道真實營運時段） ----------------
  const nowOps = getTaiwanTransitOps(nowMs);

  // 推演 1：機場進城波段（附真實即將落地班號、精準表定／預估時刻與深夜停駛替代運具）
  if (flights && flights.ok && flights.inboundCount > 0) {
    const soonIns = (flights.inboundList || [])
      .filter((f) => Number(f.effectiveMs || 0) >= nowMs - 15 * 60000)
      .slice(0, 3);
    const activeInPool = soonIns.length > 0 ? soonIns : (flights.inboundList || []).slice(0, 3);
    const inboundCountries = summarizeTopCountries(activeInPool, 3);
    const inCodes = inboundCountries.map((c) => c.code);
    const inNames = inboundCountries.map((c) => c.name).join('、') || '國際';
    const sampleIns = activeInPool
      .map((f) => `${f.flag}${f.flightNo}(${f.originName}→${f.destIata} ${f.estimatedTime || f.scheduledTime || ''})`)
      .join('、');
    if (!nowOps.airportMrtOpen) {
      const firstWindow = soonIns[0]?.customsWindowLabel || '落地後約 40–75 分鐘出關（機捷停駛 ➔ 改搭 24H 國光 1819／計程車）';
      nextSteps.push({
        horizon: '未來 0.5–3 小時（深夜紅眼落地波）',
        icon: '🛬',
        title: `${inNames}紅眼入境落地：${sampleIns || `共 ${flights.inboundCount} 班進場`}`,
        detail: `🌙 桃園機捷（23:35 收班）與北捷目前停駛中。${firstWindow}，旅客全數改由 24H 國光客運 1819、排班計程車或預約專車前往台北車站東三門、西門與中山飯店。`,
        targetStations: ['桃園機場客運／計程車區', '台北車站（1819 東三門）', '西門町 24H 商圈'],
        countries: inCodes.length > 0 ? inCodes : ['HK', 'JP']
      });
    } else {
      const firstWindow = soonIns[0]?.customsWindowLabel || '落地後約 40–75 分鐘出關搭機捷／高捷';
      nextSteps.push({
        horizon: '未來 0.5–3 小時（即時落地波）',
        icon: '🛬',
        title: `${inNames}入境班機陸續落地：${sampleIns || `共 ${flights.inboundCount} 班進場`}`,
        detail: `${firstWindow}，隨後匯入機捷 A1 台北車站、西門町、中山區飯店或高捷紅線 R4 往駁二／高鐵左營。`,
        targetStations: ['A12/A13 機場站', 'A1 台北車站', '捷運西門站'],
        countries: inCodes.length > 0 ? inCodes : ['HK', 'JP']
      });
    }
  }

  // 推演 1.5：近期離境出關波段（優先從 upcomingTimeline 與未來出境班機抓即將起飛班次，絕不誤報已起飛舊班機）
  if (flights && flights.ok && flights.outboundCount > 0) {
    const tlOuts = flightTimeline.filter((f) => f.dir === 'out' && Number(f.effectiveMs || 0) >= nowMs - 10 * 60000);
    const listOuts = (flights.outboundList || []).filter((f) => Number(f.effectiveMs || 0) >= nowMs - 10 * 60000);
    const soonOuts = (listOuts.length > 0 ? listOuts : tlOuts).slice(0, 3);
    const activeOutPool = soonOuts.length > 0 ? soonOuts : (flights.outboundList || []).slice(-2);
    const sampleOuts = activeOutPool
      .map((f) => `${f.flag}${f.flightNo}(${f.originIata || f.twAirport}${f.terminal ? ' ' + f.terminal : ''}→${f.destName || f.remoteName || ''} 起飛 ${f.estimatedTime || f.scheduledTime || ''})`)
      .join('、');
    const outCountries = summarizeTopCountries(activeOutPool, 3);
    if (!nowOps.airportMrtOpen) {
      nextSteps.push({
        horizon: '未來 1–3 小時（深夜離境起飛波）',
        icon: '🛫',
        title: `深夜離台紅眼班次：${sampleOuts || `共 ${flights.outboundCount} 班離場`}`,
        detail: '🌙 機捷（05:55 首班）與 A1 市區預辦登機（21:30 打烊）皆已收班，凌晨離台旅客均搭 24H 國光 1819 客運、計程車或機場專車直赴桃園 T1/T2 航廈報到。',
        targetStations: ['桃園機場 T1/T2 報到廳', '台北車站（1819 東三門）'],
        countries: outCountries.map((c) => c.code)
      });
    } else {
      const a1Detail = nowOps.inTownCheckInOpen
        ? '帶動台北車站 A1 市區預辦登機、機捷往機場方向與各航廈報到櫃檯／免稅退稅櫃檯人流升溫。'
        : '（註：台北車站 A1 預辦登機 21:30 已打烊）旅客搭機捷末班波段直赴各航廈報到櫃檯與出境安檢。';
      nextSteps.push({
        horizon: '未來 1–3 小時（出境起飛波）',
        icon: '🛫',
        title: `即將離台出境班次：${sampleOuts || `共 ${flights.outboundCount} 班離場`}`,
        detail: a1Detail,
        targetStations: ['A1 台北車站', 'A12/A13 機場站', '高鐵桃園 A18'],
        countries: outCountries.map((c) => c.code)
      });
    }
  }

  // 推演 2：依台灣當前時刻推演下一時段觀光波段
  const isRainy = Boolean(weather && weather.isRainy);
  if (taiwanHour >= 6 && taiwanHour < 11) {
    nextSteps.push({
      horizon: '未來 1–3 小時',
      icon: '🍜',
      title: '早餐熱點轉往永康街、龍山寺與九份瑞芳出發潮',
      detail: isRainy
        ? '受降雨影響，上午出發潮將分流至台北101、國立故宮與華山文創等室內場館，東門永康街午間美食提前排隊。'
        : '上午 09–12 點為台鐵瑞芳／十分支線、龍山寺與淡水紅線出發高峰，接著 11:30 起東門永康街小籠包與牛肉麵進入排隊尖峰。',
      targetStations: isRainy ? ['台北101/世貿站', '捷運東門站', '捷運中山站'] : ['台鐵瑞芳站', '捷運龍山寺站', '捷運東門站'],
      countries: ['JP', 'KR', 'TH', 'US_EU']
    });
  } else if (taiwanHour >= 11 && taiwanHour < 15) {
    nextSteps.push({
      horizon: '未來 1–3 小時',
      icon: '🌇',
      title: isRainy ? '午後室內商場與北投泡湯人潮接棒' : '午後進房 Check-in 與淡水／九份夕照卡位潮',
      detail: isRainy
        ? '14:00–17:00 降雨期間，台北101商場、中山誠品、北投溫泉與西門町室內商圈吸納多數自由行旅客。'
        : '14:00–17:30 適逢飯店 Check-in 加上夕照暖身，淡水老街、大稻埕碼頭、象山步道與九份茶樓將迎來單日最大拍照人流。',
      targetStations: isRainy ? ['台北101/世貿站', '捷運中山站', '捷運新北投站'] : ['捷運淡水站', '台鐵瑞芳站', '捷運北門站'],
      countries: ['JP', 'KR', 'HK', 'SG_MY']
    });
  } else if (taiwanHour >= 15 && taiwanHour < 20) {
    nextSteps.push({
      horizon: '未來 1–3 小時',
      icon: '🏮',
      title: '夜市晚餐全線引爆：饒河、士林、寧夏與西門尖峰',
      detail: '18:00–21:30 台北夜市進入全日最高峰，九份返程旅客順道停靠松山饒河街夜市，淡水回程客流銜接劍潭士林夜市與中山寧夏夜市。',
      targetStations: ['捷運松山站', '捷運劍潭站', '捷運西門站'],
      countries: ['HK', 'KR', 'JP', 'US_EU', 'SG_MY']
    });
  } else {
    nextSteps.push({
      horizon: '未來 1–3 小時（深夜時段）',
      icon: '🌙',
      title: !nowOps.airportMrtOpen
        ? '機捷與北捷皆已收班 ‧ 西門 24H 掃貨與國光 1819 深夜接駁'
        : '西門消夜續攤與深夜紅眼班機接駁',
      detail: !nowOps.airportMrtOpen
        ? '桃園機捷（23:35 收班）、北捷（00:35 收班）與高鐵目前均已停駛；外籍夜貓客流集中於西門町 24H 家樂福桂林店、中山／大安酒吧與台北車站東三門 24H 國光 1819 機場客運。'
        : '22:00 後市區觀光景點收班，人潮收斂至西門町消夜／伴手禮採買與大安信義餐酒館；紅眼航班旅客陸續由台北車站搭客運或專車赴桃園機場。',
      targetStations: !nowOps.airportMrtOpen
        ? ['西門町 24H 商圈', '台北車站（1819 東三門）', '桃園機場客運／計程車區']
        : ['捷運西門站', 'A1 台北車站', 'A12/A13 機場站'],
      countries: ['HK', 'KR', 'TH', 'SG_MY']
    });
  }

  // 推演 3：目前分時分數最高前 3 車站提醒（深夜軌道收班時誠實改報軌道休眠與清晨首班預告）
  const topStations = [...(northernHub?.stations || [])]
    .sort((a, b) => (b.slotScores[activeSlot] || 0) - (a.slotScores[activeSlot] || 0))
    .slice(0, 3);
  if (topStations.length > 0) {
    const railAllClosed = !nowOps.airportMrtOpen && !nowOps.taipeiMrtOpen;
    nextSteps.push({
      horizon: railAllClosed ? `深夜軌道休眠 (${activeSlot})` : `本時段 (${activeSlot}) 焦點站點`,
      icon: railAllClosed ? '🌙' : '📍',
      title: railAllClosed
        ? '機捷／北捷／高鐵深夜停駛中（預計 05:55–06:15 恢復首班）'
        : `北部外籍動線最活躍：${topStations.map((s) => s.name.replace(/^捷運|^台鐵|^機捷\s*/, '')).join('、')}`,
      detail: railAllClosed
        ? '目前非北部軌道營運時段，各捷運與機捷站月台無外籍人潮；紅眼客群僅集中於桃園機場航廈 24H 客運／計程車區、台北車站東三門及西門／信義深夜商圈。'
        : '依即時雷達與官方班表波段綜合推算，上述車站周邊商圈、排隊名店與轉乘月台目前外籍自由行密度最高。',
      targetStations: railAllClosed
        ? ['桃園機場客運／計程車區', '台北車站（1819 東三門）', '西門町 24H 商圈']
        : topStations.map((s) => s.name),
      countries: topStations[0].topCountries.slice(0, 4)
    });
  }

  return { happeningNow, nextSteps, flightTimeline };
}

// ============================================================================
// 五之一、在台外國人深度情報引擎（即時匯率購買力 / 在台外籍居留與 14 大生活圈 /
//         各國伴手禮與退稅攻略 / 全台外籍活動與節慶行事曆 / 實用錦囊）
// ============================================================================

const FX_CURRENCY_SPECS = [
  { code: 'JPY', flag: '🇯🇵', name: '日圓', symbol: '¥', decimals: 0 },
  { code: 'KRW', flag: '🇰🇷', name: '韓元', symbol: '₩', decimals: 0 },
  { code: 'HKD', flag: '🇭🇰', name: '港幣', symbol: 'HK$', decimals: 1 },
  { code: 'USD', flag: '🇺🇸', name: '美元', symbol: 'US$', decimals: 2 },
  { code: 'IDR', flag: '🇮🇩', name: '印尼盾', symbol: 'Rp', decimals: 0 },
  { code: 'VND', flag: '🇻🇳', name: '越盾', symbol: '₫', decimals: 0 },
  { code: 'PHP', flag: '🇵🇭', name: '菲幣', symbol: '₱', decimals: 1 },
  { code: 'THB', flag: '🇹🇭', name: '泰銖', symbol: '฿', decimals: 0 },
  { code: 'SGD', flag: '🇸🇬', name: '星幣', symbol: 'S$', decimals: 2 },
  { code: 'MYR', flag: '🇲🇾', name: '馬幣', symbol: 'RM', decimals: 2 },
  { code: 'AUD', flag: '🇦🇺', name: '澳幣', symbol: 'A$', decimals: 2 },
  { code: 'CAD', flag: '🇨🇦', name: '加幣', symbol: 'C$', decimals: 2 },
  { code: 'GBP', flag: '🇬🇧', name: '英鎊', symbol: '£', decimals: 2 },
  { code: 'EUR', flag: '🇪🇺', name: '歐元', symbol: '€', decimals: 2 }
];

function formatIsoDateUtc(ms) {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function fetchHistoricalTwdRates(dateMs, opts = {}) {
  // 嘗試目標日與前 1 日，避免假日或 CDN 延遲
  for (let offsetDays = 0; offsetDays <= 1; offsetDays += 1) {
    const dateStr = formatIsoDateUtc(dateMs - offsetDays * 86400 * 1000);
    const url = `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${dateStr}/v1/currencies/twd.min.json`;
    try {
      const res = await safeFetch(url, {
        timeoutMs: 5500,
        headers: { Accept: 'application/json' },
        isDisallowedRedirectHost: opts.isDisallowedRedirectHost
      });
      if (!res.ok) continue;
      const j = res.json();
      if (j && j.twd && typeof j.twd === 'object') {
        return { date: j.date || dateStr, rates: j.twd };
      }
    } catch (_) {
      // 忽略單日抓取失敗，優雅降級
    }
  }
  return null;
}

async function fetchLiveTwdFx(opts = {}) {
  const force = Boolean(opts.force);
  const now = Date.now();
  if (!force && upstreamCache.fx.data && now < upstreamCache.fx.expireAt) {
    return upstreamCache.fx.data;
  }
  if (upstreamCache.fx.inFlight) return upstreamCache.fx.inFlight;

  const task = (async () => {
    try {
      const res = await safeFetch('https://open.er-api.com/v6/latest/TWD', {
        timeoutMs: 6500,
        headers: { Accept: 'application/json' },
        isDisallowedRedirectHost: opts.isDisallowedRedirectHost
      });
      if (!res.ok) throw new Error(`ExchangeRate HTTP ${res.status}`);
      const json = res.json();
      const rates = json && json.rates && typeof json.rates === 'object' ? json.rates : null;
      if (!rates) throw new Error('匯率回傳格式異常');

      // 以 open.er-api 回傳之真實 UTC 基準日往回推算 7 日與 30 日，平行抓 jsDelivr 免費歷史匯率
      const baseUnixSec = Number(json.time_last_update_unix);
      const baseMs = Number.isFinite(baseUnixSec) && baseUnixSec > 1600000000 ? baseUnixSec * 1000 : Date.now();
      const [hist7, hist30] = await Promise.all([
        fetchHistoricalTwdRates(baseMs - 7 * 86400 * 1000, opts),
        fetchHistoricalTwdRates(baseMs - 30 * 86400 * 1000, opts)
      ]);

      const calcForeignPowerDeltaPct = (curPer1Twd, pastPer1Twd) => {
        if (!Number.isFinite(curPer1Twd) || !Number.isFinite(pastPer1Twd) || curPer1Twd <= 0 || pastPer1Twd <= 0) {
          return null;
        }
        // 外幣換新台幣匯率 = 1 / per1Twd；正值代表該外幣現在能換到更多新台幣（來台購買力提升）
        const curTwdPerForeign = 1 / curPer1Twd;
        const pastTwdPerForeign = 1 / pastPer1Twd;
        return Math.round(((curTwdPerForeign - pastTwdPerForeign) / pastTwdPerForeign) * 10000) / 100;
      };

      const items = FX_CURRENCY_SPECS
        .filter((sp) => Number.isFinite(Number(rates[sp.code])))
        .map((sp) => {
          const per1 = Number(rates[sp.code]);
          const lc = sp.code.toLowerCase();
          const past7 = hist7 && Number.isFinite(Number(hist7.rates[lc])) ? Number(hist7.rates[lc]) : null;
          const past30 = hist30 && Number.isFinite(Number(hist30.rates[lc])) ? Number(hist30.rates[lc]) : null;
          const change7dPct = calcForeignPowerDeltaPct(per1, past7);
          const change30dPct = calcForeignPowerDeltaPct(per1, past30);
          return {
            code: sp.code,
            flag: sp.flag,
            name: sp.name,
            symbol: sp.symbol,
            decimals: sp.decimals,
            per1Twd: Math.round(per1 * 1000000) / 1000000,
            per100Twd: Number((per1 * 100).toFixed(sp.decimals)),
            per1000Twd: Number((per1 * 1000).toFixed(sp.decimals)),
            change7dPct,
            change30dPct
          };
        });

      const result = {
        ok: items.length > 0,
        source: hist7 || hist30
          ? 'Open ExchangeRate API ＋ jsDelivr 歷史匯率（含 7日／30日購買力變動）'
          : 'Open ExchangeRate API (TWD 基準即時匯率)',
        updatedUtc: String(json.time_last_update_utc || new Date().toISOString()),
        hist7Date: hist7 ? hist7.date : '',
        hist30Date: hist30 ? hist30.date : '',
        items
      };
      upstreamCache.fx.data = result;
      upstreamCache.fx.expireAt = Date.now() + FX_TTL_MS;
      return result;
    } catch (err) {
      if (upstreamCache.fx.data) return { ...upstreamCache.fx.data, stale: true };
      return {
        ok: false,
        source: 'Open ExchangeRate API',
        updatedUtc: '',
        items: [],
        error: err ? err.message : '即時匯率抓取失敗'
      };
    }
  })().finally(() => {
    upstreamCache.fx.inFlight = null;
  });

  upstreamCache.fx.inFlight = task;
  return task;
}

const EXPAT_BRIEFING_NOISE_RE = /(\belection\b|\belections\b|\bmayor\b|\bkmt\b|\bdpp\b|\btpp\b|\bkuomintang\b|\bmissile\b|\bwarship\b|\binvasion\b|\bpla\b|\bccp\b|\bxi\s+jinping\b|\breunification\b|\bunification\b|\bcross-strait\b|\bsovereignty\b|\bazernews\b|\bsemiconductor\b|\btsmc\b|\bstock\b|\btariff\b|\bearthquake\b|\bmagnitude\b|\bquake\b|\bmurder\b|\bcrash\b|\bfatal\b|\bdeath\b|\bconvict|\barrest|\bprosecut|\bsenate\b|\bcongress\b|\bdiplomat|\bnuclear\b|\bweapon|\bkidney\b|\bcancer\b|\bsuicide\b|\bgang\b|\bscam\b|\bissuewire\b|\bpress\s+release\b|\bwrite-?up\b|\bdeath\s+metal\b|\bblack\s+metal\b|\bdoom\s+metal\b|\bgrindcore\b|\bmetal\s+gig\b|\bmetal\s+show\b|sex\s+virgin\s+killer|\bextreme\s+metal\b|\bgoat\s+worship\b|\bdiepression\b|\bblood\s+like\s+ink\b)/i;
const EXPAT_BRIEFING_TAIWAN_RE = /(\btaiwan\b|\btaiwanese\b|\btaipei\b|\btainan\b|\btaichung\b|\bkaohsiung\b|\bhualien\b|\btaitung\b|\bkeelung\b|\bjiufen\b|\balishan\b|\bkenting\b|\btaroko\b|\bsun\s+moon\s+lake\b|\bgold\s*card\b|\bthe\s+wall\b|\brevolver\b|\bparamount\b)/i;
const EXPAT_BRIEFING_POSITIVE_RE = /(\btourism\b|\btourist|\btravel\b|\bfestival\b|\bexhibition\b|\bconcert\b|\bculture\b|\bcultural\b|\bheritage\b|\bfood\b|\bnight\s*market\b|\bculinary\b|\bhotel\b|\bairport\b|\bflight\b|\btrain\b|\bmrt\b|\bhsr\b|\bexpat\b|\bexpats\b|\bforeigner|\bgold\s*card\b|\bvisa\b|\bliving\s+in\s+taiwan\b|\bcost\s+to\s+live\b|\bmuseum\b|\btemple\b|\bpicnic\b|\blantern\b|\bmarathon\b|\bfireworks\b|\bhot\s*spring\b|\bshow\b|\bstage\b|\bmusic\b|\bpark\b|\bmountain\b|\btrail\b|\bcycling\b|\bfoodie\b|\bcafe\b|\btea\b|\bcoffee\b|\bwhisky\b|\bwhiskey\b)/i;

const BRIEFING_MONTH_MAP = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7,
  sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11
};

function isExpiredEventTitle(title, nowMs) {
  const s = String(title || '');
  const twNow = new Date(nowMs + 8 * 3600 * 1000);
  const curY = twNow.getUTCFullYear();
  const todayMidnightMs = Date.UTC(curY, twNow.getUTCMonth(), twNow.getUTCDate()) - 8 * 3600 * 1000;
  let evMs = null;

  // 比對 "Nov 26" / "November 26" / "26 Nov" / "11/26"（取區間結束日如 "Nov 26-28" 的 28 日）
  const m1 = s.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:\s*[-–~]\s*(\d{1,2}))?(?:,?\s*(20\d{2}))?\b/i);
  if (m1) {
    const mon = BRIEFING_MONTH_MAP[m1[1].toLowerCase()];
    const day = parseInt(m1[3] || m1[2], 10);
    const yr = m1[4] ? parseInt(m1[4], 10) : curY;
    if (mon !== undefined && day >= 1 && day <= 31) {
      evMs = Date.UTC(yr, mon, day) - 8 * 3600 * 1000;
    }
  } else {
    const m2 = s.match(/\b(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?(?:\s*(20\d{2}))?\b/i);
    if (m2) {
      const mon = BRIEFING_MONTH_MAP[m2[2].toLowerCase()];
      const day = parseInt(m2[1], 10);
      const yr = m2[3] ? parseInt(m2[3], 10) : curY;
      if (mon !== undefined && day >= 1 && day <= 31) {
        evMs = Date.UTC(yr, mon, day) - 8 * 3600 * 1000;
      }
    }
  }

  if (evMs === null) return false;
  // 若事件日期落在過去 1 至 90 天之間，判定為已結束過期活動予以排除（跨年如 12 月預告 1 月活動不受影響）
  const diffDays = (todayMidnightMs - evMs) / 86400000;
  return diffDays >= 1 && diffDays <= 90;
}

function decodeSimpleXmlEntities(s) {
  return String(s || '')
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => {
      const cp = parseInt(d, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .trim();
}

function parseSimpleRssBriefings(xml, maxItems = 25) {
  const out = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(xml)) !== null && out.length < maxItems) {
    const blk = m[1];
    const getTag = (t) => {
      const tm = blk.match(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${t}>`, 'i'));
      return tm ? decodeSimpleXmlEntities(tm[1]) : '';
    };
    const title = getTag('title');
    const link = getTag('link');
    const pubDate = getTag('pubDate');
    const source = getTag('source');
    if (!title || !link) continue;
    const cleanTitle = source && title.endsWith(` - ${source}`) ? title.slice(0, -(` - ${source}`.length)).trim() : title;
    const ts = pubDate ? Date.parse(pubDate) : Date.now();
    out.push({
      title: cleanTitle,
      url: link,
      source: source || '',
      createdAt: Number.isFinite(ts) ? new Date(ts).toISOString() : new Date().toISOString()
    });
  }
  return out;
}

async function fetchExpatBriefings(opts = {}) {
  const force = Boolean(opts.force);
  const now = Date.now();
  if (!force && upstreamCache.expatBriefings.data && now < upstreamCache.expatBriefings.expireAt) {
    return upstreamCache.expatBriefings.data;
  }
  if (upstreamCache.expatBriefings.inFlight) return upstreamCache.expatBriefings.inFlight;

  const task = (async () => {
    try {
      const [cnaRes, evRes, fEventsRes, expatNewsRes, ttRes] = await Promise.allSettled([
        safeFetch('https://feeds.feedburner.com/rsscna/engnews', {
          timeoutMs: 7000,
          headers: { Accept: 'application/rss+xml, application/xml, text/xml;q=0.9' },
          isDisallowedRedirectHost: opts.isDisallowedRedirectHost
        }),
        safeFetch('https://news.google.com/rss/search?q=(%22Taipei+festival%22+OR+%22Taiwan+lantern%22+OR+%22Taipei+exhibition%22+OR+%22Taiwan+tourism%22+OR+%22Taipei+concert%22)+when:21d&hl=en-US&gl=US&ceid=US:en', {
          timeoutMs: 7000,
          headers: { Accept: 'application/rss+xml, application/xml, text/xml;q=0.9' },
          isDisallowedRedirectHost: opts.isDisallowedRedirectHost
        }),
        safeFetch('https://tw.forumosa.com/c/taiwan-events-listings/taipei-xinbei-events/101.json', {
          timeoutMs: 7000,
          headers: { Accept: 'application/json' },
          isDisallowedRedirectHost: opts.isDisallowedRedirectHost
        }),
        safeFetch('https://news.google.com/rss/search?q=(%22living+in+Taiwan%22+OR+%22expats+in+Taiwan%22+OR+%22Gold+Card+Taiwan%22+OR+%22foreign+tourists+Taiwan%22)+when:30d&hl=en-US&gl=US&ceid=US:en', {
          timeoutMs: 7000,
          headers: { Accept: 'application/rss+xml, application/xml, text/xml;q=0.9' },
          isDisallowedRedirectHost: opts.isDisallowedRedirectHost
        }),
        safeFetch('https://www.taipeitimes.com/xml/index.rss', {
          timeoutMs: 7000,
          headers: { Accept: 'application/rdf+xml, application/xml, text/xml;q=0.9' },
          isDisallowedRedirectHost: opts.isDisallowedRedirectHost
        })
      ]);

      const rawList = [];
      if (cnaRes.status === 'fulfilled' && cnaRes.value.ok) {
        const items = parseSimpleRssBriefings(cnaRes.value.text(), 40);
        for (const it of items) {
          if (EXPAT_BRIEFING_NOISE_RE.test(it.title)) continue;
          if (!EXPAT_BRIEFING_POSITIVE_RE.test(it.title)) continue;
          rawList.push({ ...it, source: 'Focus Taiwan (中央社英文)', kind: 'culture', kindLabel: '文化／觀光新聞' });
        }
      }
      if (ttRes.status === 'fulfilled' && ttRes.value.ok) {
        const items = parseSimpleRssBriefings(ttRes.value.text(), 35);
        for (const it of items) {
          if (EXPAT_BRIEFING_NOISE_RE.test(it.title)) continue;
          if (!EXPAT_BRIEFING_POSITIVE_RE.test(it.title)) continue;
          rawList.push({ ...it, source: 'Taipei Times (台北時報)', kind: 'culture', kindLabel: '英文報精選' });
        }
      }
      if (fEventsRes.status === 'fulfilled' && fEventsRes.value.ok) {
        try {
          const j = fEventsRes.value.json();
          const topics = (j?.topic_list?.topics || []).filter((t) => t && !t.pinned && !/^About the /i.test(t.title || ''));
          let forumosaTaken = 0;
          for (const t of topics) {
            if (forumosaTaken >= 2) break;
            const cleanT = String(t.title || '').replace(/:[a-z0-9_+-]+:/gi, '').trim();
            if (!cleanT || EXPAT_BRIEFING_NOISE_RE.test(cleanT) || isExpiredEventTitle(cleanT, now)) continue;
            rawList.push({
              title: cleanT,
              url: `https://tw.forumosa.com/t/${encodeURIComponent(t.slug || 'topic')}/${t.id}`,
              source: 'Forumosa 在台外僑活動',
              kind: 'event',
              kindLabel: '在台外僑現場活動',
              createdAt: t.created_at || t.bumped_at || new Date().toISOString()
            });
            forumosaTaken += 1;
          }
        } catch (_) {}
      }
      if (expatNewsRes.status === 'fulfilled' && expatNewsRes.value.ok) {
        const items = parseSimpleRssBriefings(expatNewsRes.value.text(), 12);
        for (const it of items) {
          if (EXPAT_BRIEFING_NOISE_RE.test(`${it.title} ${it.source}`) || !EXPAT_BRIEFING_TAIWAN_RE.test(it.title)) continue;
          if (isExpiredEventTitle(it.title, now)) continue;
          rawList.push({ ...it, source: it.source || '在台外僑生活誌', kind: 'expat', kindLabel: '旅台／移居指南' });
        }
      }
      if (evRes.status === 'fulfilled' && evRes.value.ok) {
        const items = parseSimpleRssBriefings(evRes.value.text(), 18);
        for (const it of items) {
          if (EXPAT_BRIEFING_NOISE_RE.test(`${it.title} ${it.source}`) || !EXPAT_BRIEFING_TAIWAN_RE.test(it.title)) continue;
          if (!EXPAT_BRIEFING_POSITIVE_RE.test(it.title) || isExpiredEventTitle(it.title, now)) continue;
          rawList.push({ ...it, source: it.source || 'Taiwan Events', kind: 'event', kindLabel: '展覽／節慶動態' });
        }
      }

      // 去重並限制單一來源不壟斷版面，依最新時間排序取前 10 則
      const seen = new Set();
      const sourceCount = new Map();
      const deduped = [];
      rawList.sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
      for (const it of rawList) {
        const k = it.title.toLowerCase().slice(0, 48);
        if (seen.has(k)) continue;
        const sc = sourceCount.get(it.source) || 0;
        const maxPerSrc = it.source.includes('Forumosa') ? 2 : 4;
        if (sc >= maxPerSrc) continue;
        seen.add(k);
        sourceCount.set(it.source, sc + 1);
        deduped.push(it);
        if (deduped.length >= 10) break;
      }

      const translateFn = opts.translateTexts || intelConfig.translateTexts;
      if (typeof translateFn === 'function' && deduped.length > 0) {
        try {
          const tr = await translateFn(deduped.map((d) => d.title), { sourceLang: 'en', targetLang: 'zh-TW' });
          if (tr && Array.isArray(tr.translations)) {
            for (let i = 0; i < deduped.length; i += 1) {
              if (tr.translations[i]) {
                deduped[i].titleZh = String(tr.translations[i])
                  .replace(/台灣觀光局|臺灣觀光局|台觀光局/g, '台灣觀光署')
                  .replace(/中央氣象局/g, '中央氣象署')
                  .replace(/酒店/g, '飯店');
              }
            }
          }
        } catch (_) {}
      }

      const result = {
        ok: deduped.length > 0,
        items: deduped
      };
      upstreamCache.expatBriefings.data = result;
      upstreamCache.expatBriefings.expireAt = Date.now() + EXPAT_TTL_MS;
      return result;
    } catch (err) {
      if (upstreamCache.expatBriefings.data) return { ...upstreamCache.expatBriefings.data, stale: true };
      return { ok: false, items: [], error: err ? err.message : '在台外籍頭條抓取失敗' };
    }
  })().finally(() => {
    upstreamCache.expatBriefings.inFlight = null;
  });

  upstreamCache.expatBriefings.inFlight = task;
  return task;
}

// ---------- Forumosa 在台外僑深度生活熱議脈動（簽證金卡 / 在台工作 / 生活日常） ----------

const EXPAT_LIFE_BOARDS = [
  { id: 'visa', label: '🛂 簽證與就業金卡', url: 'https://tw.forumosa.com/c/legal/visa-residency-issues/59.json', limit: 5 },
  { id: 'work', label: '💼 在台工作與遠距', url: 'https://tw.forumosa.com/c/work/working-in-taiwan/31.json', limit: 4 },
  { id: 'life', label: '🏠 在台生活與租屋', url: 'https://tw.forumosa.com/c/life/living-in-taiwan/28.json', limit: 4 }
];

const EXPAT_LIFE_NOISE_RE = /(\bnuclear\b|\bearthquake|\bquake|\btyphoon|\bwar\b|\bmissile|\belection|\bpolitics|\bmurder|\bcrime|\bscam|\bcrash\b|\baccident\b|\bfatal\b|\bkilled\b|\bdeath\b|\btrump|\bxi\s+jinping|\bchina\s+invad)/i;

async function fetchExpatLifePulse(opts = {}) {
  const force = Boolean(opts.force);
  const now = Date.now();
  if (!force && upstreamCache.expatLifePulse.data && now < upstreamCache.expatLifePulse.expireAt) {
    return upstreamCache.expatLifePulse.data;
  }
  if (upstreamCache.expatLifePulse.inFlight) return upstreamCache.expatLifePulse.inFlight;

  const task = (async () => {
    try {
      const settled = await Promise.allSettled(
        EXPAT_LIFE_BOARDS.map(async (b) => {
          const res = await safeFetch(b.url, {
            timeoutMs: 7000,
            headers: { Accept: 'application/json' },
            isDisallowedRedirectHost: opts.isDisallowedRedirectHost
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const j = res.json();
          const topics = (j?.topic_list?.topics || []).filter((t) =>
            t && !t.pinned && !t.pinned_globally && !/^About the /i.test(t.title || '')
          );
          const picked = [];
          for (const t of topics) {
            const cleanT = String(t.title || '').replace(/:[a-z0-9_+-]+:/gi, '').replace(/\s{2,}/g, ' ').trim();
            if (!cleanT || cleanT.length < 8 || EXPAT_LIFE_NOISE_RE.test(cleanT)) continue;
            picked.push({
              id: `flife_${t.id}`,
              board: b.id,
              boardLabel: b.label,
              title: cleanT,
              titleZh: '',
              url: `https://tw.forumosa.com/t/${encodeURIComponent(t.slug || 'topic')}/${t.id}`,
              replies: Number(t.reply_count || 0),
              views: Number(t.views || 0),
              likes: Number(t.like_count || 0),
              updatedAt: t.bumped_at || t.last_posted_at || t.created_at || new Date().toISOString()
            });
            if (picked.length >= b.limit) break;
          }
          return picked;
        })
      );

      const items = [];
      for (const r of settled) {
        if (r.status === 'fulfilled') items.push(...r.value);
      }
      items.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));

      const translateFn = opts.translateTexts || intelConfig.translateTexts;
      if (typeof translateFn === 'function' && items.length > 0) {
        try {
          const tr = await translateFn(items.map((x) => x.title), { sourceLang: 'en', targetLang: 'zh-TW' });
          if (tr && Array.isArray(tr.translations)) {
            for (let i = 0; i < items.length; i += 1) {
              if (tr.translations[i]) {
                items[i].titleZh = String(tr.translations[i])
                  .replace(/台灣觀光局|臺灣觀光局/g, '台灣觀光署')
                  .replace(/超線程|超級線程/g, '精華總討論串')
                  .replace(/線程/g, '討論串')
                  .replace(/在線/g, '線上')
                  .replace(/軟件/g, '軟體')
                  .replace(/服務器/g, '伺服器')
                  .replace(/默認/g, '預設')
                  .replace(/網絡/g, '網路')
                  .replace(/視頻/g, '影片')
                  .replace(/數據/g, '資料')
                  .replace(/信息/g, '資訊')
                  .replace(/酒店/g, '飯店');
              }
            }
          }
        } catch (_) {}
      }

      const result = { ok: items.length > 0, items: items.slice(0, 12) };
      if (result.ok) {
        upstreamCache.expatLifePulse.data = result;
        upstreamCache.expatLifePulse.expireAt = Date.now() + EXPAT_TTL_MS;
      }
      return result;
    } catch (err) {
      if (upstreamCache.expatLifePulse.data) return { ...upstreamCache.expatLifePulse.data, stale: true };
      return { ok: false, items: [], error: err ? err.message : '外僑深度討論抓取失敗' };
    }
  })().finally(() => {
    upstreamCache.expatLifePulse.inFlight = null;
  });

  upstreamCache.expatLifePulse.inFlight = task;
  return task;
}

// 內政部移民署在台有效居留外僑結構基準（透明標示為官方統計基準，非即時感測）
const DEEP_RESIDENT_DEMOGRAPHICS = {
  source: '內政部移民署有效外僑居留證、勞動部、教育部與交通部觀光署統計基準',
  totalResidentsLabel: '約 88–92 萬名在台有效居留外籍人士（不含短期免簽觀光客）',
  note: '除短期入境觀光客外，全台常住外籍人士涵蓋產業與社福移工、大專與華語中心留學生、外商白領與就業金卡及依親居留者（註：各類別因勞動部／教育部涵蓋短期研習或僑外生與移民署居留證口徑略有重疊，占比為有效外僑居留證結構估計值）。',
  roles: [
    { id: 'workers', icon: '🏗️', label: '產業與社福移工', countLabel: '約 74–78 萬人', sharePct: 81, hubs: '台北車站、中壢、桃園後站、台中東協廣場、高雄車站', peak: '週日 10:00–19:00' },
    { id: 'students', icon: '🎓', label: '外籍留學生與華語生', countLabel: '約 8–11 萬人（含學位與華語）', sharePct: 10, hubs: '師大、公館、台大、政大、成大、逢甲、淡江', peak: '平日課後 ＆ 週五夜' },
    { id: 'professionals', icon: '💼', label: '外商白領／金卡與依親', countLabel: '約 6–8 萬人（含金卡 1.2 萬+）', sharePct: 9, hubs: '信義、大安、天母、中山條通、竹北高鐵', peak: '週五晚 ＆ 週末早午餐' },
    { id: 'tourists', icon: '🧳', label: '短期國際自由行與團客', countLabel: '年入境逾 780 萬人次', sharePct: 100, hubs: '西門、北車、九份、101、永康、淡水、日月潭、墾丁', peak: '每日 09:00–22:00' }
  ],
  byNationality: [
    { code: 'ID', flag: '🇮🇩', name: '印尼', sharePct: 33.8, mainRole: '看護／漁工／留學生', weekendHub: '台北車站大廳、台中東協廣場、中壢後站' },
    { code: 'VN', flag: '🇻🇳', name: '越南', sharePct: 29.6, mainRole: '製造業／大學與技職生／新住民', weekendHub: '中壢火車站、桃園後站、台中第一廣場、台南永康' },
    { code: 'PH', flag: '🇵🇭', name: '菲律賓', sharePct: 18.2, mainRole: '科技業製造／社福／外師', weekendHub: '中山北路聖多福教堂（小菲律賓）、新竹、楠梓' },
    { code: 'TH', flag: '🇹🇭', name: '泰國', sharePct: 8.4, mainRole: '營建與製造／觀光客', weekendHub: '桃園火車站前、中壢、台北地下街、西門町' },
    { code: 'MY', flag: '🇲🇾', name: '馬來西亞', sharePct: 2.8, mainRole: '僑外留學生／專業白領', weekendHub: '公館、師大、信義、逢甲、西門町' },
    { code: 'JP', flag: '🇯🇵', name: '日本', sharePct: 2.1, mainRole: '日商駐台／華語生／高頻觀光客', weekendHub: '中山條通、林森北路、天母、永康街' },
    { code: 'US', flag: '🇺🇸', name: '美國與歐美', sharePct: 2.4, mainRole: '科技白領／就業金卡／外師', weekendHub: '天母、大安、師大、信義、竹北、墾丁' },
    { code: 'KR', flag: '🇰🇷', name: '韓國與港澳', sharePct: 2.7, mainRole: '駐台商務／留學生／移居族', weekendHub: '西門町、永康街、林口、淡水、台中西區' }
  ]
};

// 全台 14 大在台外國人生活聚落與週末集散地深度檔案（使用精準商圈與多語別名避免跨區灌水）
const EXPAT_NEIGHBORHOODS = [
  {
    id: 'nb-zhongshan-tiaotong', name: '中山條通／林森北路日僑圈', city: '台北市', region: 'north', group: 'expat_pro',
    groupLabel: '僑民白領', flags: ['🇯🇵'], station: '捷運中山站／善導寺站', peakTime: '平日晚間 18:30–23:30 ＆ 週末',
    vibe: '台北歷史最悠久的日商駐台與居酒屋生活圈，高密度日式料理、大倉久和與老爺飯店外賓核心。',
    highlights: ['六條通至九條通日式居酒屋', '大倉久和 The Nine 牛軋糖', '誠品南西選物'],
    keywords: ['中山站', '中山南西', '條通', '林森北', '大倉久和', '赤峰街', 'zhongshan', 'linsen', 'tiaotong', 'okura', 'オークラ', '中山駅']
  },
  {
    id: 'nb-tianmu', name: '天母國際使館與歐美日僑圈', city: '台北市', region: 'north', group: 'expat_pro',
    groupLabel: '僑民白領', flags: ['🇺🇸', '🇯🇵', '🇪🇺'], station: '捷運芝山站／明德站轉公車', peakTime: '週六日 10:00–20:00',
    vibe: '台北美國學校、日僑學校與歐洲學校聚落，週末天母圓環市集與異國早午餐餐廳外籍家庭密度全台最高。',
    highlights: ['天母廣場週末創意市集', '使館特區與美日僑學校周邊', '大葉高島屋與美式漢堡名店'],
    keywords: ['天母', 'tianmu', '芝山', '高島屋', 'テンム', '티엔무', 'taipei american school']
  },
  {
    id: 'nb-shida-yongkang', name: '師大／永康／公館外籍生與文青圈', city: '台北市', region: 'north', group: 'student_nomad',
    groupLabel: '留學與數位遊牧', flags: ['🇺🇸', '🇫🇷', '🇯🇵', '🇰🇷'], station: '捷運東門站／台電大樓站／公館站', peakTime: '每日 12:00–22:00',
    vibe: '師大國語教學中心與台大國際生大本營，融合永康街鼎泰豐、溫州街獨立咖啡館與深夜精釀酒吧。',
    highlights: ['師大國語中心外籍華語生聚落', '永康街小籠包與芒果冰', '溫州街／青田街老屋茶館與咖啡廳'],
    keywords: ['師大夜市', '師大路', '永康街', '永康', '公館', '溫州街', 'shida', 'yongkang', 'gongguan', 'dongmen', '永康街', '융캉제']
  },
  {
    id: 'nb-daan-xinyi', name: '大安／信義就業金卡與數位遊牧圈', city: '台北市', region: 'north', group: 'student_nomad',
    groupLabel: '留學與數位遊牧', flags: ['🇺🇸', '🇬🇧', '🇸🇬', '🇦🇺'], station: '捷運台北101／世貿站／大安站', peakTime: '週五晚 19:00–02:00 ＆ 週末',
    vibe: '台灣就業金卡（Gold Card）外籍科技白領與數位遊牧族最愛居住帶，共享工作空間、信義戶外酒吧與四四南村市集聚集。',
    highlights: ['信義微風南山／ATT 戶外餐酒館', '四四南村週末文創市集', '大安區數位遊牧咖啡館與健身房'],
    keywords: ['信義區', '信義商圈', '大安區', '台北101', '台北 101', '四四南村', 'xinyi', 'daan', 'taipei 101', 'gold card', 'digital nomad']
  },
  {
    id: 'nb-ximen-main', name: '西門町／北車自由行與夜購核心', city: '台北市', region: 'north', group: 'tourist_hub',
    groupLabel: '觀光潮旅', flags: ['🇰🇷', '🇭🇰', '🇹🇭', '🇸🇬'], station: '捷運西門站／台北車站', peakTime: '每日 14:00–23:30',
    vibe: '全台自由行國際房客最密集不夜城，24 小時家樂福桂林店是韓國與港星馬旅客離境前最後掃貨聖地。',
    highlights: ['西門紅樓戶外酒吧區', '24H 家樂福桂林店（韓客伴手禮聖地）', '唐吉訶德與換匯一條街'],
    keywords: ['西門町', '西門紅樓', '西門', '家樂福桂林', 'ximen', 'ximending', 'シメン', '시먼딩', 'ซีเหมินติง']
  },
  {
    id: 'nb-little-manila', name: '中山北路三段「小菲律賓 (Little Manila)」', city: '台北市', region: 'north', group: 'sea_community',
    groupLabel: '東南亞社群', flags: ['🇵🇭'], station: '捷運民權西路站／圓山站', peakTime: '週日 08:00–19:00（極高密度）',
    vibe: '以聖多福天主堂英語彌撒為中心，延伸至金萬萬名店城，集結道地菲式烤乳豬、匯款行、貨運寄箱與假日市集。',
    highlights: ['聖多福教堂英語彌撒', '金萬萬名店城菲式美食街', '東南亞跨國匯兌與包裹直寄店'],
    keywords: ['聖多福', '小菲律賓', 'little manila', 'st. christopher', '中山北路三段', '晴光市場', '金萬萬']
  },
  {
    id: 'nb-tms-hall', name: '台北車站黑白棋盤大廳 ＆ 印尼街', city: '台北市', region: 'north', group: 'sea_community',
    groupLabel: '東南亞社群', flags: ['🇮🇩', '🇵🇭', '🇻🇳', '🇹🇭'], station: '台北車站（三鐵共構＋機捷 A1）', peakTime: '週日 09:00–20:00（萬人聚會核心）',
    vibe: '週日全台東南亞外籍朋友最指標的相聚地標，緊鄰北平西路與台北地下街清真印尼餐飲店與穆斯林友善商店。',
    highlights: ['台北車站大廳週末席地野餐聚會', '台北地下街 Y 區印尼小吃與清真雜貨', '桃園機捷 A1 預辦登機雙向匯流'],
    keywords: ['台北車站', '臺北車站', '北車', 'taipei main station', '台北地下街', '印尼街', '北平西路', '타이베이 메인역']
  },
  {
    id: 'nb-huaxin-street', name: '新北中和華新街「緬甸街」', city: '新北市', region: 'north', group: 'sea_community',
    groupLabel: '東南亞社群', flags: ['🇲🇲', '🇹🇭'], station: '捷運南勢角站（4 號出口步行 6 分）', peakTime: '每日早餐 07:00–13:00 ＆ 週日',
    vibe: '全台最道地的緬甸華僑與滇緬異國美食一條街，印度甩餅、魚湯麵、緬式奶茶吸引眾多歐美與日本美食探索者專程朝聖。',
    highlights: ['道地緬甸魚湯麵與印度烤餅早午餐', '四月新北潑水節文化慶典', '東南亞香料雜貨行'],
    keywords: ['華新街', '緬甸街', 'huaxin', 'burma street', 'little burma', '南勢角']
  },
  {
    id: 'nb-zhongli-taoyuan', name: '中壢車站 ＆ 桃園後站東南亞商圈', city: '桃園市', region: 'north', group: 'sea_community',
    groupLabel: '東南亞社群', flags: ['🇻🇳', '🇮🇩', '🇹🇭', '🇵🇭'], station: '台鐵中壢站／桃園火車站後站', peakTime: '週六日 10:00–21:00',
    vibe: '北台灣工業區移工與新住民週末最大生活商圈，中平商圈與桃園後站遍布越南河粉、泰式卡拉 OK、印尼商店與跨國物流。',
    highlights: ['中壢車站前越南法式麵包與河粉名店', '桃園後站東南亞百貨超市', '機捷延伸銜接青埔華泰名品城'],
    keywords: ['中壢', '中平商圈', '桃園後站', '桃園火車站', '青埔', '華泰名品城', 'zhongli', 'gloria outlets']
  },
  {
    id: 'nb-zhubei-hsinchu', name: '新竹竹科／竹北高鐵外籍工程師圈', city: '新竹縣市', region: 'north', group: 'expat_pro',
    groupLabel: '僑民白領', flags: ['🇺🇸', '🇯🇵', '🇳🇱', '🇮🇳'], station: '高鐵新竹站／台鐵六家站', peakTime: '平日晚間 ＆ 週末',
    vibe: '荷蘭 ASML、美日半導體設備外商駐台工程師與印度科技人才核心聚落，高鐵竹北站周邊匯聚道地印度咖哩、日式燒肉與歐式餐酒館。',
    highlights: ['竹北高鐵特區國際餐廳聚落', '關新路外籍工程師精釀酒吧', '新竹城隍廟週末外國客小吃'],
    keywords: ['竹北', '竹科', '關新路', '新竹城隍廟', '新竹科學園區', 'zhubei', 'hsinchu science park']
  },
  {
    id: 'nb-asean-square', name: '台中東協廣場（第一廣場）＆ 勤美草悟道', city: '台中市', region: 'central', group: 'sea_community',
    groupLabel: '東南亞社群', flags: ['🇻🇳', '🇮🇩', '🇵🇭', '🇺🇸'], station: '台鐵台中站（步行 3 分）', peakTime: '週日 09:30–20:00',
    vibe: '中台灣最具代表性的「小東南亞」地標大樓（四國超市、美食與假日市集），而西區勤美草悟道則是歐美外師與日客最愛漫步聚落。',
    highlights: ['東協廣場四國道地異國料理', '宮原眼科（日韓港澳必朝聖）', '勤美誠品綠園道與審計新村市集'],
    keywords: ['東協廣場', '第一廣場', '勤美', '草悟道', '宮原眼科', '審計新村', '逢甲夜市', 'asean square', 'miyahara', 'fengjia', '미야하라']
  },
  {
    id: 'nb-tainan-west-central', name: '台南中西區／安平慢旅與數位遊牧圈', city: '台南市', region: 'south', group: 'student_nomad',
    groupLabel: '留學與數位遊牧', flags: ['🇯🇵', '🇺🇸', '🇪🇺'], station: '台鐵台南站／高鐵沙崙轉區間車', peakTime: '週五至週日 11:00–22:00',
    vibe: '日本「台灣重度回訪客」與歐美慢旅作家最鍾愛的古都生活圈，神農街、國華街小吃與老宅酒吧呈現濃郁台味美學。',
    highlights: ['神農街與正興街老屋酒吧聚落', '台南牛肉湯與擔仔麵美食路線', '安平古堡與漁光島夕陽'],
    keywords: ['安平', '神農街', '國華街', '正興街', '赤崁樓', '孔廟', '漁光島', 'anping', 'shennong', 'tainan']
  },
  {
    id: 'nb-kaohsiung-pier2', name: '高雄駁二／亞灣／旗津港灣外籍圈', city: '高雄市', region: 'south', group: 'tourist_hub',
    groupLabel: '觀光潮旅', flags: ['🇯🇵', '🇺🇸', '🇵🇭', '🇰🇷'], station: '高雄捷運鹽埕埔站／輕軌駁二大義站', peakTime: '週五晚至週日 14:00–22:00',
    vibe: '國際郵輪靠港、高雄巨蛋／世運主場館國際演唱會湧入大量日韓東南亞粉絲，加上駁二市集與旗津港灣異國酒吧，全年氣候晴暖。',
    highlights: ['駁二藝術特區與大港橋夕陽市集', '六合夜市與鹽埕老字號美食', '國際巨星演唱會外籍粉絲潮'],
    keywords: ['駁二', '大港橋', '旗津', '西子灣', '六合夜市', '瑞豐夜市', '鹽埕', '蓮池潭', 'pier-2', 'pier2', 'cijin', 'liuhe', 'lotus pond']
  },
  {
    id: 'nb-kenting-east', name: '花蓮／台東東河／恆春墾丁戶外長住圈', city: '花蓮／台東／屏東', region: 'east', group: 'tourist_hub',
    groupLabel: '觀光潮旅', flags: ['🇺🇸', '🇦🇺', '🇪🇺', '🇭🇰'], station: '台鐵花蓮站／台東站／高鐵左營轉墾丁快線', peakTime: '週末與秋冬避寒季',
    vibe: '歐美澳紐衝浪客、潛水教練與單車環島外籍旅人最愛的東海岸與恆春半島長住聚落，充滿國際背包客棧與海景咖啡廳。',
    highlights: ['台東都蘭／東河國際衝浪聚落', '恆春古城異國餐酒館與潛水中心', '花蓮七星潭與花東縱谷單車線'],
    keywords: ['七星潭', '太魯閣', '東大門夜市', '都蘭', '東河', '伯朗大道', '墾丁', '恆春', 'hualien', 'taitung', 'kenting', 'taroko', 'dulan']
  }
];

// 各國旅客必買伴手禮矩陣 ＋ 10 大退稅血拚熱區 ＋ 2026 外籍旅客退稅實務
const SHOPPING_TAX_REFUND = {
  taxRefundRules: [
    { icon: '🧾', title: '退稅門檻 NT$2,000', desc: '持非中華民國護照（或入台證）於貼有 TRS 退稅標誌之同一特約商店，當日累積消費含稅滿新台幣 2,000 元即可申辦。' },
    { icon: '💰', title: '營業稅 5%（實退約 4%）', desc: '台灣消費稅率為 5%，扣除 20% 退稅手續費後實際退還約商品售價 4%，單日單店消費 NT$48,000 以下可申請現場小額退稅領現。' },
    { icon: '✈️', title: '離境前 90 天內機場核驗', desc: '於桃園機場（T1/T2 出境大廳電子退稅機）、松山機場或高雄小港機場托運行李前完成海關查驗，可選現金、信用卡或電子支付退還。' }
  ],
  byCountry: [
    {
      code: 'JP', flag: '🇯🇵', name: '日本旅客必買清單', avgSpend: '人均購物約 NT$8,000–16,000',
      topItems: ['鳳梨酥（微熱山丘／佳德）', '大倉久和 The Nine 牛軋糖', '迪化街漁師網「茄芷袋」', '台灣高山烏龍茶／東方美人茶', '大同電鍋迷你周邊與茶具'],
      topStores: ['迪化街高建桶店', '永康街來好 LAI HAO', '台北101 伴手禮區', '誠品生活南西']
    },
    {
      code: 'KR', flag: '🇰🇷', name: '韓國旅客必買清單', avgSpend: '人均購物約 NT$7,500–15,000',
      topItems: ['甜滿／蜜密蔥軋餅（牛軋餅）', '三點一刻奶茶／立頓原味奶茶', '好來（黑人）牙膏＆熊寶貝衣物香氛', '噶瑪蘭 Kavalan 威士忌', '芒果果凍／牛軋糖'],
      topStores: ['24H 家樂福桂林店（西門）', '永康街甜滿排隊名店', '西門町伴手禮街', '昇恆昌免稅店']
    },
    {
      code: 'HK', flag: '🇭🇰', name: '港澳旅客必買清單', avgSpend: '人均購物約 NT$9,000–18,000',
      topItems: ['老天祿滷味／鴨舌', '海邊走走蛋捲／青鳥旅行', '台灣面膜與開架藥妝', '文創設計服飾與選物', '台灣水果乾與太陽餅'],
      topStores: ['西門町老天祿／屈臣氏康是美', '中山南西赤峰街商圈', '誠品松菸／信義區', '華泰名品城 Outlet']
    },
    {
      code: 'US', flag: '🇺🇸', name: '歐美旅客必買清單', avgSpend: '人均購物約 NT$6,500–14,000',
      topItems: ['阿里山／梨山高山手採烏龍茶', '噶瑪蘭單一麥芽威士忌', '故宮文創與鶯歌陶瓷茶具', '手工鳳梨酥與花生糖', '誠品／華山台灣獨立設計品'],
      topStores: ['永康街茶行與嶢陽茶行', '華山1914／松菸文創園區', '國立故宮博物院商店', '台北101 精品與觀景台']
    },
    {
      code: 'TH', flag: '🇹🇭', name: '泰國旅客必買清單', avgSpend: '人均購物約 NT$8,500–16,000',
      topItems: ['西門町潮流鞋款與運動服飾', '台灣開架保養品與面膜', '3C 配件與蘋果／耳機退稅', '黑糖珍奶麻糬與鳳梨酥', '三井／華泰 Outlet 精品'],
      topStores: ['西門町潮流街區', '信義區百貨退稅圈', '華泰名品城（機捷 A18）', '光華商場／三創生活']
    },
    {
      code: 'SGMY', flag: '🇸🇬', name: '星馬旅客必買清單', avgSpend: '人均購物約 NT$9,500–19,000',
      topItems: ['台灣經典糕餅（佳德／小潘／太陽餅）', '開架美妝與台灣洗護髮品', '滷味零食、王子麵與肉鬆蛋捲', '文青服飾與鞋包', '逢甲／西門潮流小物'],
      topStores: ['西門町與台北車站地下街', '台中宮原眼科／逢甲商圈', '華泰名品城 Outlet', '各大百貨退稅櫃檯']
    }
  ],
  hotZones: [
    { name: '西門町 ＆ 24H 家樂福桂林店', city: '台北市', station: '捷運西門站', tag: '韓港星馬掃貨聖地', taxRefund: true },
    { name: '台北101 ＆ 信義百貨退稅廊帶', city: '台北市', station: '捷運台北101／市政府站', tag: '國際精品與現場退稅', taxRefund: true },
    { name: '迪化街大稻埕文創乾貨圈', city: '台北市', station: '捷運北門站／大橋頭站', tag: '日客茄芷袋／茶葉／南北貨', taxRefund: true },
    { name: '中山南西 ＆ 赤峰街設計商圈', city: '台北市', station: '捷運中山站', tag: '港澳日韓青年潮流選物', taxRefund: true },
    { name: '華泰名品城 Gloria Outlets', city: '桃園市', station: '機捷 A18 高鐵桃園站', tag: '離境前 19 分鐘直達機場血拚', taxRefund: true },
    { name: '永康街文青選物與茶行', city: '台北市', station: '捷運東門站', tag: '來好文創／蔥軋餅／烏龍茶', taxRefund: true },
    { name: '昇恆昌內湖旗艦／機場免稅', city: '台北市／桃園', station: '桃園機場 T1/T2', tag: '噶瑪蘭威士忌／市區預購機場提', taxRefund: true },
    { name: '高雄漢神巨蛋 ＆ 駁二倉庫群', city: '高雄市', station: '高捷巨蛋站／輕軌駁二', tag: '南台灣退稅精品與港灣文創', taxRefund: true }
  ]
};

// 台灣年度 10 大外國人湧入高峰節慶與大型活動行事曆（雙數編排避免 2 欄孤立卡）
const FESTIVAL_CALENDAR = [
  { month: 1,  months: [1, 2],  name: '台北101 跨年煙火 ＆ 農曆春節迪化街年貨大街', region: '台北／全台', countries: '🇭🇰 🇯🇵 🇰🇷 🇸🇬 🇺🇸', impact: '極高峰', desc: '信義區跨年湧入數十萬海內外旅客，1 月中下旬迪化街年貨大街與春節廟會吸引大量港星馬與歐美旅人。' },
  { month: 2,  months: [2, 3],  name: '平溪天燈節 ＆ 台灣燈會', region: '新北平溪／全台', countries: '🇰🇷 🇯🇵 🇹🇭 🇺🇸 🇭🇰', impact: '極高峰', desc: '獲選全球此生必訪節慶之一，瑞芳／十分平溪線與主燈區湧入爆量日韓泰歐美攝影與自由行客群。' },
  { month: 3,  months: [3, 4],  name: '阿里山／陽明山櫻花季 ＆ 大甲媽祖遶境', region: '嘉義／台北／中台灣', countries: '🇭🇰 🇸🇬 🇯🇵 🇺🇸', impact: '高峰', desc: '賞櫻包車與高鐵南下爆滿；三月瘋媽祖吸引大量歐美文化紀錄片團隊與深度文化旅人跟隨進香。' },
  { month: 4,  months: [4, 5],  name: '澎湖國際海上花火節 ＆ 桐花季', region: '澎湖／桃竹苗', countries: '🇭🇰 🇸🇬 🇯🇵', impact: '高峰', desc: '離島旅遊旺季起跑，澎湖花火無人機秀與海島跳島行程吸引港澳星馬與自由行客。' },
  { month: 5,  months: [5, 6],  name: '台北國際電腦展 COMPUTEX ＆ 端午國際龍舟賽', region: '台北南港／大佳河濱', countries: '🇺🇸 🇪🇺 🇯🇵 🇰🇷 🇮🇳', impact: '商務極高峰', desc: '全球科技大廠 CEO 與數萬名歐美日韓買主湧入南港展覽館、信義與大安五星飯店一房難求。' },
  { month: 7,  months: [7, 8],  name: '大稻埕夏日節煙火 ＆ 台東國際熱氣球嘉年華', region: '台北大稻埕／台東鹿野', countries: '🇭🇰 🇯🇵 🇰🇷 🇸🇬 🇹🇭', impact: '暑假高峰', desc: '暑假親子與學生自由行主力，每週三晚間大稻埕碼頭外國旅客與攝影客爆滿。' },
  { month: 9,  months: [9],     name: '日月潭國際萬人泳渡 ＆ 中秋烤肉賞月季', region: '南投日月潭／全台', countries: '🇭🇰 🇸🇬 🇯🇵 🇺🇸 🇦🇺', impact: '秋季高峰', desc: '吸引逾千名海外泳客跨海挑戰 3,000 公尺日月潭，中秋全台烤肉與文旦月餅文化更是旅人熱拍焦點。' },
  { month: 10, months: [10],    name: '台灣同志大遊行 Taiwan Pride（亞洲最大）', region: '台北市府／西門紅樓', countries: '🇯🇵 🇰🇷 🇭🇰 🇹🇭 🇺🇸 🇸🇬', impact: '極高峰', desc: '每年 10 月底吸引數萬名日韓港泰星馬與歐美旅客專程飛台參與，西門町與信義區訂房率逼近滿房。' },
  { month: 11, months: [11, 12], name: '新北歡樂耶誕城 ＆ 北投／礁溪秋冬溫泉季', region: '新北板橋／北投／宜蘭', countries: '🇭🇰 🇸🇬 🇲🇾 🇯🇵 🇰🇷', impact: '冬季高峰', desc: '板橋車站周邊晚間湧入大量港澳與東南亞旅客打卡耶誕燈海，北投與烏來溫泉旅宿進入全年最旺季。' },
  { month: 12, months: [12],    name: '台北馬拉松 ＆ 年末跨年演唱會季（北高雙蛋）', region: '台北／高雄', countries: '🇯🇵 🇭🇰 🇰🇷 🇸🇬 🇺🇸', impact: '極高峰', desc: '超過 4,000 位外籍跑者來台參賽，加上大巨蛋／高雄世運國際巨星演唱會推升跨年旅宿與機票需求。' }
];

// 12 大客源國免簽入境天數與 TWAC 線上入國登記表矩陣（透明標示為外交部領事事務局現行常規基準）
const VISA_ENTRY_MATRIX = [
  { code: 'JP', flag: '🇯🇵', country: '日本', days: '90 天免簽', rule: '護照效期僅須長於擬停留期間即可（免滿 3 個月限制，持回程機票，行前填寫 TWAC）', badge: '免簽 90 日' },
  { code: 'KR', flag: '🇰🇷', country: '韓國', days: '90 天免簽', rule: '護照效期需 6 個月以上，行前 3 日內填寫 TWAC 線上入國登記表', badge: '免簽 90 日' },
  { code: 'US', flag: '🇺🇸', country: '美國／加拿大', days: '90 天免簽', rule: '美國護照效期涵蓋停留期即可，建議出發前線上填妥 TWAC', badge: '免簽 90 日' },
  { code: 'EU', flag: '🇪🇺', country: '歐盟／英國／申根', days: '90 天免簽', rule: '護照效期需 6 個月以上，入境免紙本直接刷護照核對 TWAC', badge: '免簽 90 日' },
  { code: 'AU', flag: '🇦🇺', country: '澳洲／紐西蘭', days: '90 天免簽', rule: '護照效期需 6 個月以上，可免簽觀光、商務與探親', badge: '免簽 90 日' },
  { code: 'SG', flag: '🇸🇬', country: '新加坡', days: '30 天免簽', rule: '護照效期需 6 個月以上，可搭配自動通關互惠快速入境', badge: '免簽 30 日' },
  { code: 'MY', flag: '🇲🇾', country: '馬來西亞', days: '30 天免簽', rule: '護照效期需 6 個月以上，自由行與商務免簽入境', badge: '免簽 30 日' },
  { code: 'HK', flag: '🇭🇰', country: '香港／澳門', days: '30 天網簽／落地簽', rule: '港澳永久居民可於線上免費申請「入台證」列印或機場落地簽', badge: '免費網簽' },
  { code: 'TH', flag: '🇹🇭', country: '泰國', days: '14 天試辦免簽', rule: '護照效期需 6 個月以上、備妥回程機票與住宿證明（依外交部最新公告展延）', badge: '免簽 14 日' },
  { code: 'PH', flag: '🇵🇭', country: '菲律賓', days: '14 天試辦免簽', rule: '護照效期需 6 個月以上、備妥回程機票與財力／住宿證明', badge: '免簽 14 日' },
  { code: 'VN', flag: '🇻🇳', country: '越南', days: '觀光簽／有條件免簽', rule: '持美、加、英、歐盟申根、紐、澳有效或十年內簽證／居留證可網申 14 日（註：越南籍不適用日、韓簽證）', badge: '有條件免簽' },
  { code: 'ID', flag: '🇮🇩', country: '印尼', days: '觀光簽／有條件免簽', rule: '持美加英歐紐澳有效簽證可網申 14 日免費入台許可（持日韓簽證須附曾入境紀錄），享穆斯林友善接待', badge: '有條件免簽' }
];

// 外國旅人與新到在台外僑 6 大必備生活生存錦囊
const LIVING_SURVIVAL_CARDS = [
  { icon: '🔌', title: '電壓 110V ＆ 雙扁插頭 (Type A/B)', tag: '隨插即用', desc: '與美、加、日相同 110V / 60Hz 雙扁平插孔；歐、英、港、星馬與韓系圓腳插頭須自備轉接頭，飯店櫃檯多可免費借用。' },
  { icon: '📶', title: '機場 SIM／eSIM 與免費 iTaiwan Wi-Fi', tag: '落地連網', desc: '桃園機場入境大廳中華電信／台灣大哥大／遠傳櫃檯提供 3–30 日不限速 5G 旅遊卡，亦可出發前線上安裝 eSIM。' },
  { icon: '💳', title: '現金＋悠遊卡＋LINE Pay 黃金組合', tag: '支付習慣', desc: '百貨、連鎖店與超商皆支援信用卡與 Apple Pay，但夜市攤販與傳統小吃多收新台幣現金，建議隨身備妥千元小鈔與悠遊卡。' },
  { icon: '🧾', title: '統一發票對獎 ＆ 行動載具文化', tag: '台灣特色', desc: '台灣超商、餐飲與商店消費皆開立統一發票，每逢單月 25 日開獎，外國人持護照居留證或中獎發票亦可合法兌領獎金！' },
  { icon: '🚛', title: '垃圾車《給愛麗絲》音樂 ＆ 專用袋', tag: '長住必知', desc: '雙北實施垃圾費隨袋徵收（超商購買藍／粉專用袋），每日晚間聽見《給愛麗絲》或《少女的祈禱》即下樓分類倒垃圾。' },
  { icon: '🏥', title: '全民健保 6 個月門檻 ＆ 就醫指引', tag: '醫療保障', desc: '外籍受僱者與就業金卡受僱首日即可納保，學生與其他居留滿 6 個月強制加入健保；短期旅客建議投保海外突發醫療險。' }
];

// 經典台灣日常消費物價基準（搭配即時匯率動態換算）
const TAIWAN_PRICE_BENCHMARKS = [
  { id: 'boba', icon: '🧋', name: '手搖珍珠奶茶', twd: 65, note: '巷口連鎖手搖飲大杯' },
  { id: 'mrt_airport', icon: '🚇', name: '桃園機捷直達車', twd: 160, note: 'TPE 機場直達台北車站 A1' },
  { id: 'beef_noodle', icon: '🍜', name: '名店紅燒牛肉麵', twd: 180, note: '台北經典牛肉麵／小籠包入門' },
  { id: 'night_market', icon: '🍢', name: '夜市澎湃小吃組', twd: 350, note: '雞排＋胡椒餅＋蚵仔煎＋果汁' },
  { id: 'hsr_south', icon: '🚅', name: '高鐵台北 ⇄ 高雄', twd: 1490, note: '標準車廂單程 96 分鐘直達' },
  { id: 'tax_refund', icon: '🧾', name: '外籍退稅門檻 (TRS)', twd: 2000, note: '滿額實退約 4%（約省 NT$80）' }
];

// 在台外國人實用生活與緊急支援熱線（支援一鍵撥打與複製）
const PRACTICAL_GUIDE = [
  { icon: '☎️', title: '1990 外來人士在台生活諮詢熱線', badge: '7 語免費', phone: '1990', desc: '內政部移民署提供中、英、日、越、印、泰、柬 7 國語言免費諮詢（居留、簽證、交通、醫療與消費協助）。' },
  { icon: '🧳', title: '0800-011-765 觀光署 24H 旅遊熱線', badge: '24 小時', phone: '0800-011-765', desc: '交通部觀光署全天候中／英／日／韓語旅遊急難協助、景點交通與消費申訴專線。' },
  { icon: '🚓', title: '110 報案（外事警察英語服務）', badge: '緊急警政', phone: '110', desc: '全天候緊急報案、護照遺失報案證明與外事警察多語協助；非緊急案件亦可至各分局外事科辦理。' },
  { icon: '🚑', title: '119 救護車 ＆ 消防急難救援', badge: '緊急醫療', phone: '119', desc: '突發傷病、山林迷途或火警即刻撥打 119，各大醫院急診室均備有英文病歷與國際醫療窗口。' },
  { icon: '🚇', title: 'TPASS 1200 ＆ 悠遊卡／一卡通', badge: '交通必備', phone: '', desc: '短期觀光客於機場購買悠遊卡／北北基好玩卡即可暢搭捷運台鐵公車與超商結帳；長住外僑推薦 TPASS 1200 基北北桃無限搭月票。' },
  { icon: '🛂', title: 'TWAC 線上入國登記 ＆ 就業金卡', badge: '入出境須知', phone: '', desc: '免簽旅客抵台前 3 日內填妥 TWAC 線上入國登記表可加速通關；遠距工作者可申辦台灣就業金卡或數位遊牧簽證。' }
];

const SHIDA_FALSE_POSITIVE_RE = /(?<!設計|工程|建築|料理|攝影|營養|護理|律師|會計|老師|國|中|大|小)師大/;

function matchNeighborhoodInPost(nb, hayRaw) {
  const hayLow = hayRaw.toLowerCase();
  for (const kw of nb.keywords) {
    const kLow = kw.toLowerCase();
    if (kLow === '師大') {
      if (SHIDA_FALSE_POSITIVE_RE.test(hayRaw)) return true;
      continue;
    }
    if (/^[a-z0-9\s.-]+$/i.test(kLow)) {
      const escaped = kLow.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(hayLow)) return true;
    } else if (hayLow.includes(kLow)) {
      return true;
    }
  }
  return false;
}

// 全台清真認證 (Halal) 與穆斯林友善旅遊／祈禱室指南（服務佔在台外僑 33.8% 之印尼與星馬客群）
const HALAL_MUSLIM_GUIDE = {
  summary: '台灣獲「全球穆斯林旅遊指數 (GMTI)」非伊斯蘭教合作組織 (Non-OIC) 目的地前 3 名，桃園機場、台北車站、高鐵多站及全台逾 300 家餐廳與飯店已通過清真或穆斯林友善認證。',
  prayerRooms: [
    { name: '台北清真寺 (Taipei Grand Mosque)', area: '台北市大安區（大安森林公園旁）', station: '捷運大安森林公園站 2 號出口', note: '全台最具代表性清真寺，週五聚禮聚集眾多印尼／馬來西亞／中東外僑。' },
    { name: '台北車站 B1 穆斯林祈禱室', area: '台北市中正區（台鐵西側大廳旁）', station: '台北車站（三鐵共構）', note: '附小淨設施與方向指標，緊鄰台北地下街 Y 區清真印尼餐飲街。' },
    { name: '桃園國際機場 T1／T2 祈禱室', area: '桃園機場出入境管制區內外', station: '機捷 A12／A13 站', note: '24 小時開放，設男女分區淨身設施與禮拜毯。' },
    { name: '台中清真寺 ＆ 東協廣場清真區', area: '台中市南屯區／中區', station: '台鐵台中站／中捷大慶站', note: '中台灣印尼社群核心聚會與清真認證牛肉麵、印尼自助餐熱區。' }
  ],
  halalFoodHubs: [
    '台北大安／公館清真牛肉麵（張家／昆明園／清真中國牛肉麵食館）',
    '台北地下街 Y 區 ＆ 北平西路道地印尼巴東飯 (Nasi Padang)',
    '台北 101／西門町／信義區清真認證鳳梨酥與伴手禮專櫃',
    '台中東協廣場 ＆ 高雄清真寺（苓雅區）周邊清真餐飲圈'
  ]
};

// 10 大客源國駐台辦事處／領事館緊急連絡名錄（護照遺失與急難救助）
const EMBASSY_OFFICES = [
  { flag: '🇺🇸', country: '美國 (AIT 美國在台協會)', area: '台北市內湖區金湖路 100 號', station: '捷運內湖站', phone: '02-2162-2000', note: '護照補發、美國公民急難救助（24H 總機轉接）' },
  { flag: '🇯🇵', country: '日本台灣交流協會（台北事務所）', area: '台北市松山區慶城街 28 號', station: '捷運南京復興站', phone: '02-2713-8000', note: '護照遺失歸國證明、日僑安全諮詢（另有高雄事務所）' },
  { flag: '🇰🇷', country: '駐台北韓國代表部', area: '台北市基隆路一段 333 號 15 樓', station: '捷運台北101／世貿站', phone: '02-2758-8320', note: '國貿大樓 15 樓，辦理韓國護照急件與旅台協助' },
  { flag: '🇹🇭', country: '泰國貿易經濟辦事處', area: '台北市市民大道三段 206 號', station: '捷運忠孝復興站', phone: '02-2775-2211', note: '泰籍旅客與在台泰僑文件與急難協助' },
  { flag: '🇻🇳', country: '駐台北越南經濟文化辦事處', area: '台北市松江路 65 號 3 樓', station: '捷運松江南京站', phone: '02-2516-6626', note: '越籍旅客／留學生／移工護照與領務服務' },
  { flag: '🇮🇩', country: '駐台北印尼經濟貿易代表處 (KDEI)', area: '台北市內湖區瑞光路 550 號 6 樓', station: '捷運西湖站', phone: '02-8752-6170', note: '全台最大外僑社群領務與 24H 保護專線窗口' },
  { flag: '🇵🇭', country: '馬尼拉經濟文化辦事處 (MECO)', area: '台北市內湖區洲子街 55 號', station: '捷運港墘站', phone: '02-2658-8825', note: '台北／台中／高雄三處據點，服務菲籍旅客與僑民' },
  { flag: '🇸🇬', country: '新加坡駐台北商務辦事處', area: '台北市仁愛路四段 85 號 9 樓', station: '捷運忠孝敦化站', phone: '02-2772-1940', note: '星籍旅客緊急文件與商務領務協助' },
  { flag: '🇬🇧', country: '英國在台辦事處 (BOT)', area: '台北市信義區松高路 9-11 號 26 樓（統一國際大樓）', station: '捷運市政府站 2 號出口', phone: '02-8758-2088', note: '英國公民緊急旅行文件 (ETD) 24 小時領事支援' },
  { flag: '🇪🇺', country: '歐洲經貿辦事處 (EETO)', area: '台北市信義區基隆路一段 333 號 16 樓 1603 室', station: '捷運台北101／世貿站', phone: '02-2757-7211', note: '歐盟公民協調與各歐洲會員國駐台代表處轉介' }
];

// 外國人長住台灣與就業金卡實戰步驟卡
const EXPAT_LONG_STAY_STEPS = [
  { icon: '💳', step: 'Step 1', title: '就業金卡 / 數位遊牧簽證 / ARC 居留證', desc: '年薪或專業資格達標可線上申辦「台灣就業金卡」（整合工作證＋居留＋再入國），申辦免先找雇主，1–3 年效期且首日即享健保資格。' },
  { icon: '🏦', step: 'Step 2', title: '統一證號 (UI No.) 與銀行開戶', desc: '內政部已全面換發與台灣身分證相同格式（1 英＋9 數）之外來人口統一證號，持護照與居留證／統一證號表即可於郵局、中信、國泰、玉山開立台幣帳戶與簽帳金融卡。' },
  { icon: '🏠', step: 'Step 3', title: '在台租屋（591／MyRoomAbroad／Facebook）', desc: '台灣租屋普遍押金 2 個月、租期 1 年，簽約務必確認是否可申請租屋補助、設籍與台水台電計費，外國人友善仲介與短租平台集中在台北大安／信義／中山／師大。' },
  { icon: '🚗', step: 'Step 4', title: '國際駕照 (IDP) 與台灣駕照互惠免試換發', desc: '短期觀光客持互惠國國際駕照＋本國駕照可合法租車（30 天內直接開，逾 30 天須至監理站辦理簽證）；日、韓、美多州、歐盟多國居留者可免路考直接換台灣駕照。' },
  { icon: '📑', step: 'Step 5', title: '報稅 183 天居住者門檻（每年 5 月申報）', desc: '同一課稅年度在台居留滿 183 天即視為「台灣稅務居住者」，享 5% 起累進稅率與各項免稅額扣除額（未滿 183 天薪資扣繳率為 18%），就業金卡更享首 5 年高薪減半免稅優惠。' }
];

// 100% 源自本輪真實貼文與外僑討論的「口碑亮點 vs 求助痛點」實測分析（絕不捏造）
function buildForeignerSentimentPulse(posts, expatLifeItems = []) {
  const praiseRules = [
    { id: 'food', icon: '🍜', label: '夜市美食、小籠包與手搖飲 CP 值高', re: /(\bfood\b|\bdelicious\b|\byummy\b|\btasty\b|\bnight\s*market\b|\bxiaolongbao\b|\bboba\b|\bbeef\s+noodle|\bdin\s+tai\s+fung\b|美味しい|おいしい|グルメ|夜市|小籠包|牛肉麵|珍奶|美食|맛집|อร่อย|ngon)/i },
    { id: 'scenery', icon: '⛰️', label: '山海風光、九份山城與老街文化氛圍', re: /(\bbeautiful\b|\bamazing\b|\bscenic\b|\bsunset\b|\bview\b|\bjiufen\b|\btemple\b|\bmountain\b|\btrail\b|\bhiking\b|絶景|綺麗|九份|老街|夕陽|步道|風景|예쁘|สวย|đẹp)/i },
    { id: 'transit', icon: '🚇', label: '捷運／高鐵準時乾淨、機捷串聯便利', re: /(\bmrt\b|\bhsr\b|\bthsr\b|\btrain\b|\bmetro\b|\beasycard\b|\bclean\b|\bconvenient\b|\bairport\s+mrt\b|捷運|高鐵|機捷|悠遊卡|便利|電車|지하철|รถไฟฟ้า)/i },
    { id: 'hospitality', icon: '💛', label: '台灣人情味、治安良好與獨旅友善', re: /(\bfriendly\b|\bkind\b|\bsafe\b|\bsolo\s+travel\b|\bhospitality\b|\blove\s+taiwan\b|\bhelpful\b|優しい|親切|安全|一人旅|獨旅|友善|친절|ปลอดภัย)/i },
    { id: 'stay_cafe', icon: '☕', label: '特色咖啡館、溫泉湯屋與高質感設計旅宿', re: /(\bcafe\b|\bcoffee\b|\bhot\s+spring\b|\bonsen\b|\bhotel\b|\btea\s+house\b|\bbrunch\b|咖啡|溫泉|泡湯|飯店|カフェ|温泉|카페|온천)/i }
  ];

  const painRules = [
    { id: 'visa_admin', icon: '🛂', label: '簽證延期、APRC 進度、就業金卡與行政手續', re: /(\bvisa\b|\baprc\b|\barc\b|\bgold\s*card\b|\bresiden|\bimmigration\b|\btax\b|\bbank\b|\bpermit\b|簽證|居留|金卡|開戶|報稅|入台證)/i },
    { id: 'weather_rain', icon: '🌧️', label: '北部降雨濕冷、霧雨或天候影響行程', re: /(\brain\b|\brainy\b|\bhumid\b|\bfog\b|\btyphoon\b|\bweather\b|\bcold\b|\bumbrella\b|下雨|降雨|雨天|濕冷|雨|비\s*오|ฝน)/i },
    { id: 'crowd_queue', icon: '⏳', label: '名店排隊久候、訂房緊張或搶票難度', re: /(\bqueue\b|\bwait\b|\bwaiting\b|\bcrowded\b|\bline\b|\bsold\s+out\b|\bbook|\breserv|排隊|候位|人潮|人多|滿房|搶票|行列|줄|대기)/i },
    { id: 'payment_cash', icon: '💵', label: '夜市現金需求、支付方式或匯率換匯疑問', re: /(\bcash\b|\bcredit\s+card\b|\bexchange\b|\batm\b|\bpayment\b|\bprice\b|\bcost\b|\bexpensive\b|\bcheap\b|現金|刷卡|換匯|匯率|花費|預算|現金のみ|환전|เงินสด)/i },
    { id: 'housing_work', icon: '🏠', label: '在台租屋、找工作、遠距共享空間與語言溝通', re: /(\brent\b|\bhousing\b|\bapartment\b|\bjob\b|\bcoworking\b|\bwork\b|\bchinese\b|\bmandarin\b|\blanguage\b|租屋|工作|求職|學中文|溝通|語言)/i }
  ];

  const allCorpus = [
    ...(Array.isArray(posts) ? posts.map((p) => `${p.title || ''} ${p.text || ''} ${p.translatedText || ''}`) : []),
    ...(Array.isArray(expatLifeItems) ? expatLifeItems.map((x) => `${x.title || ''} ${x.titleZh || ''}`) : [])
  ];
  const totalDocs = Math.max(1, allCorpus.length);

  const tally = (rules) =>
    rules
      .map((r) => {
        let count = 0;
        for (const txt of allCorpus) {
          if (r.re.test(txt)) count += 1;
        }
        return {
          id: r.id,
          icon: r.icon,
          label: r.label,
          count,
          sharePct: Math.round((count / totalDocs) * 100)
        };
      })
      .sort((a, b) => b.count - a.count);

  return {
    sampleSize: allCorpus.length,
    basis: `即時統計本輪 ${allCorpus.length} 則真實外國人社群貼文與在台外僑論壇討論之關鍵語意命中次數`,
    praiseTop: tally(praiseRules),
    painTop: tally(painRules)
  };
}

function buildDeepTaiwanIntel({ taipeiWeather, liveFx, expatBriefings, expatLifePulse, posts, nowMs }) {
  const regionalWeather = Array.isArray(taipeiWeather?.regionalWeather) ? taipeiWeather.regionalWeather : [];
  let weatherFlowSummary = '全台 6 大旅遊圈（北／中／南／東／墾丁／澎湖）即時氣象與 AQI 同步中';
  if (regionalWeather.length >= 3) {
    const north = regionalWeather[0];
    const south = regionalWeather[2];
    const northAqiTxt = Number.isFinite(north.usAqi) ? `‧ AQI ${north.usAqi}(${north.aqiLabel})` : '';
    const southAqiTxt = Number.isFinite(south.usAqi) ? `‧ AQI ${south.usAqi}(${south.aqiLabel})` : '';
    if (north.isRainy && !south.isRainy) {
      weatherFlowSummary = `北部（${north.tempC ?? '--'}°C ${north.conditionLabel}${northAqiTxt}）偏濕，中南部（${south.tempC ?? '--'}°C ${south.conditionLabel}${southAqiTxt}）晴暖舒適 ➔ 自由行旅客高機率搭高鐵南移台中／台南／高雄避雨！`;
    } else if (Number.isFinite(north.tempC) && Number.isFinite(south.tempC) && south.tempC - north.tempC >= 3.5) {
      weatherFlowSummary = `南北溫差達 ${(south.tempC - north.tempC).toFixed(1)}°C（台北 ${north.tempC}°C${northAqiTxt} vs 南部 ${south.tempC}°C${southAqiTxt}）➔ 台北適合逛街泡湯、中南部與恆春半島戶外古蹟與海灣體感最佳。`;
    } else {
      weatherFlowSummary = `全台 6 區普遍舒適（台北 ${north.tempC ?? '--'}°C${northAqiTxt} ‧ 南部 ${south.tempC ?? '--'}°C${southAqiTxt}）➔ 山城、老街、單車環島與離島跳島皆為黃金天候。`;
    }
  }

  // 計算 14 大外國人生活聚落於本輪真實貼文中的即時提及熱度（精準詞界＋單一作者每聚落最多計 1 則防灌水）
  const enrichedNeighborhoods = EXPAT_NEIGHBORHOODS.map((nb) => {
    let liveMentions = 0;
    const seenAuthors = new Set();
    for (const p of posts) {
      const hay = `${p.title || ''} ${p.text || ''} ${p.translatedText || ''} ${(p.spotNames || []).join(' ')}`;
      if (matchNeighborhoodInPost(nb, hay)) {
        const aKey = String(p.author?.id || p.author?.handle || p.id || '').toLowerCase();
        if (aKey && seenAuthors.has(aKey)) continue;
        if (aKey) seenAuthors.add(aKey);
        liveMentions += 1;
      }
    }
    return {
      ...nb,
      liveMentions
    };
  });

  // 自動標註本月與下月即將登場之台灣節慶高峰
  const twNow = new Date(nowMs + 8 * 3600 * 1000);
  const curMonth = twNow.getUTCMonth() + 1;
  const nextMonth = curMonth === 12 ? 1 : curMonth + 1;
  const festivalCalendar = FESTIVAL_CALENDAR.map((f) => {
    const isNow = f.months.includes(curMonth);
    const isSoon = !isNow && f.months.includes(nextMonth);
    return {
      ...f,
      status: isNow ? 'now' : (isSoon ? 'soon' : 'later'),
      statusLabel: isNow ? '🔥 本月進行中' : (isSoon ? '⏳ 下月登場' : `${f.month} 月高峰`)
    };
  }).sort((a, b) => {
    const rank = { now: 0, soon: 1, later: 2 };
    return (rank[a.status] - rank[b.status]) || (a.month - b.month);
  });

  const lifeItems = expatLifePulse && Array.isArray(expatLifePulse.items) ? expatLifePulse.items : [];
  const sentimentPulse = buildForeignerSentimentPulse(posts, lifeItems);

  return {
    regionalWeather,
    weatherFlowSummary,
    liveFx: liveFx || { ok: false, items: [] },
    dailyBudgetTwd: [
      { tier: '背包省旅', twd: 1800, desc: '青旅床位＋夜市小吃＋捷運公車' },
      { tier: '自由行商旅', twd: 4500, desc: '三星商旅＋特色餐廳／咖啡＋高鐵／包車' },
      { tier: '精品五星慢旅', twd: 11000, desc: '五星設計飯店＋米其林台菜＋專車接駁' }
    ],
    priceBenchmarks: TAIWAN_PRICE_BENCHMARKS,
    residentDemographics: DEEP_RESIDENT_DEMOGRAPHICS,
    expatNeighborhoods: enrichedNeighborhoods,
    shoppingTaxRefund: SHOPPING_TAX_REFUND,
    visaEntryMatrix: VISA_ENTRY_MATRIX,
    livingSurvival: LIVING_SURVIVAL_CARDS,
    expatLifePulse: lifeItems,
    sentimentPulse,
    halalMuslimGuide: HALAL_MUSLIM_GUIDE,
    embassyOffices: EMBASSY_OFFICES,
    expatLongStaySteps: EXPAT_LONG_STAY_STEPS,
    festivalCalendar,
    expatBriefings: expatBriefings && Array.isArray(expatBriefings.items) ? expatBriefings.items : [],
    practicalGuide: PRACTICAL_GUIDE
  };
}

// ============================================================================
// 五之二、外國人最愛台灣咖啡廳 ＆ 特色名店直達庫（32 間精準店名 × 即時貼文點名偵測）
// ============================================================================

const FOREIGNER_FAVORITE_SHOPS = [
  // ---------- ☕ 冠軍咖啡 ＆ 老宅特色咖啡館 (11 間) ----------
  {
    id: 'shop-simple-kaffa-huashan',
    name: 'Simple Kaffa 興波咖啡（華山旗艦店）',
    enName: 'Simple Kaffa Flagship',
    category: 'cafe',
    categoryLabel: '☕ 冠軍咖啡',
    city: '台北市',
    region: 'north',
    area: '中正區忠孝東路二段（華山旁）',
    station: '捷運善導寺站 6 號出口（步行 4 分）',
    countries: ['JP', 'KR', 'US', 'HK', 'SEA'],
    flags: ['🇺🇸', '🇯🇵', '🇰🇷', '🇭🇰'],
    signature: '皺皺半熟蜂蜜蛋糕、阿里山手沖咖啡、黑糖拿鐵',
    priceHint: 'NT$ 200–350',
    peakHours: '10:30–16:30（常需現場候位）',
    whyForeignersLove: 'WBC 世界咖啡師大賽冠軍吳則霖主理，連年入選 Big 7 Travel 全球最佳咖啡館，歐美與日韓咖啡迷來台必朝聖第一站。',
    keywords: ['興波咖啡', '興波', 'simple kaffa', 'シンプルカファ', '심플카파'],
    googleQuery: 'Simple Kaffa 興波咖啡 華山旗艦店',
    igTag: 'simplekaffa',
    naverQuery: '타이베이 심플카파',
    tabelogQuery: 'Simple Kaffa 台北'
  },
  {
    id: 'shop-simple-kaffa-sola',
    name: 'Simple Kaffa Sola 天空興波（台北 101 88F）',
    enName: 'Simple Kaffa Sola Taipei 101',
    category: 'cafe',
    categoryLabel: '☕ 高空景觀咖啡',
    city: '台北市',
    region: 'north',
    area: '信義區台北 101 大樓 88 樓',
    station: '捷運台北 101／世貿站 4 號出口',
    countries: ['KR', 'JP', 'HK', 'US', 'SEA'],
    flags: ['🇰🇷', '🇯🇵', '🇭🇰', '🇸🇬'],
    signature: '高空限定台灣單品手沖、天空興波創意調飲',
    priceHint: 'NT$ 300–550（需線上預約或現場候位）',
    peakHours: '14:00–18:30（日落黃金場最搶手）',
    whyForeignersLove: '全台最高雲端咖啡館，免買觀景台門票即可在 88 樓邊俯瞰台北盆地日落與信義區夜景邊喝世界冠軍咖啡。',
    keywords: ['天空興波', 'simple kaffa sola', '台北101 88樓', 'taipei 101 coffee'],
    googleQuery: 'Simple Kaffa Sola 天空興波 台北101',
    igTag: 'simplekaffasola',
    naverQuery: '타이베이 101 심플카파 솔라',
    tabelogQuery: 'Simple Kaffa Sola 台北101'
  },
  {
    id: 'shop-fika-fika',
    name: 'Fika Fika Cafe（伊通公園創始店）',
    enName: 'Fika Fika Cafe',
    category: 'cafe',
    categoryLabel: '☕ 冠軍咖啡',
    city: '台北市',
    region: 'north',
    area: '中山區伊通街（伊通公園旁）',
    station: '捷運松江南京站 5 號出口（步行 4 分）',
    countries: ['US', 'JP', 'KR', 'HK'],
    flags: ['🇺🇸', '🇯🇵', '🇰🇷', '🇭🇰'],
    signature: '北歐淺焙手沖、黑糖拿鐵、卡布奇諾與熱壓吐司',
    priceHint: 'NT$ 180–320',
    peakHours: '09:30–16:00（外籍數位遊牧族極多）',
    whyForeignersLove: '北歐盃咖啡烘焙大賽冠軍創辦，明亮簡約北歐風與插座環境深受歐美數位遊牧族、日韓自由行旅人喜愛。',
    keywords: ['fika fika', '伊通街咖啡', 'フィカフィカ'],
    googleQuery: 'Fika Fika Cafe 伊通街',
    igTag: 'fikafikacafe',
    naverQuery: '타이베이 피카피카 카페',
    tabelogQuery: 'Fika Fika Cafe 台北'
  },
  {
    id: 'shop-rufous-coffee',
    name: 'Rufous Coffee Roasters（復興南路店）',
    enName: 'Rufous Coffee Roasters',
    category: 'cafe',
    categoryLabel: '☕ 職人自家烘焙',
    city: '台北市',
    region: 'north',
    area: '大安區復興南路二段',
    station: '捷運科技大樓站（步行 3 分）',
    countries: ['JP', 'US', 'KR', 'HK'],
    flags: ['🇯🇵', '🇺🇸', '🇰🇷', '🇭🇰'],
    signature: '冰滴咖啡、法蘭絨手沖、焦糖蘋果派與肉桂捲',
    priceHint: 'NT$ 180–300',
    peakHours: '13:00–17:30',
    whyForeignersLove: '多次入榜 Big 7 Travel 亞洲 50 最佳咖啡館，沉穩木質老派職人吧台是日本與歐美精品咖啡發燒友口袋名店。',
    keywords: ['rufous coffee', 'rufous', 'ルーファス'],
    googleQuery: 'Rufous Coffee Roasters 台北',
    igTag: 'rufouscoffee',
    naverQuery: '타이베이 루퍼스 커피',
    tabelogQuery: 'Rufous Coffee 台北'
  },
  {
    id: 'shop-fong-da-coffee',
    name: '蜂大咖啡（西門町 1956 老字號）',
    enName: 'Fong Da Coffee',
    category: 'cafe',
    categoryLabel: '☕ 昭和老派咖啡',
    city: '台北市',
    region: 'north',
    area: '萬華區成都路（西門町）',
    station: '捷運西門站 1 號出口（步行 2 分）',
    countries: ['HK', 'JP', 'KR', 'SEA'],
    flags: ['🇭🇰', '🇯🇵', '🇰🇷', '🇸🇬'],
    signature: '冰滴咖啡、合桃酥／鮑魚酥／雞仔餅、火腿蛋吐司早餐',
    priceHint: 'NT$ 120–240',
    peakHours: '08:30–11:30 早餐時段 ＆ 14:30–17:30',
    whyForeignersLove: '1956 年開業至今的台北老派咖啡廳代表，門口整排玻璃罐中式糕點與水滴咖啡座是港澳與日本旅客最愛打卡的復古風景。',
    keywords: ['蜂大咖啡', 'fong da coffee', 'fong da', 'フォンダーコーヒー'],
    googleQuery: '蜂大咖啡 Fong Da Coffee 西門',
    igTag: '蜂大咖啡',
    naverQuery: '타이베이 펑다커피',
    tabelogQuery: '蜂大咖啡 台北'
  },
  {
    id: 'shop-astoria-cafe',
    name: '明星咖啡館（武昌街 1949 俄式文學老館）',
    enName: 'Astoria Cafe',
    category: 'cafe',
    categoryLabel: '☕ 歷史老派咖啡',
    city: '台北市',
    region: 'north',
    area: '中正區武昌街一段（城中市場旁）',
    station: '捷運西門站／台大醫院站（步行 6 分）',
    countries: ['JP', 'HK', 'US'],
    flags: ['🇯🇵', '🇭🇰', '🇺🇸'],
    signature: '俄羅斯軟糖、羅宋湯、維也納咖啡與老台北午茶',
    priceHint: 'NT$ 220–450',
    peakHours: '13:30–17:00',
    whyForeignersLove: '白先勇、三毛等文豪寫作據點，一樓俄式麵包房與二樓優雅歐風沙龍對日本文化深度客與港澳旅人極具魅力。',
    keywords: ['明星咖啡館', 'astoria cafe', '明星西點', 'アストリア'],
    googleQuery: '明星咖啡館 Astoria Cafe 台北',
    igTag: '明星咖啡館',
    naverQuery: '타이베이 아스토리아 카페',
    tabelogQuery: '明星咖啡館 台北'
  },
  {
    id: 'shop-san-formosan',
    name: '森高砂咖啡館（大稻埕台灣產區精品豆）',
    enName: 'San Formosan Coffee',
    category: 'cafe',
    categoryLabel: '☕ 台灣原生豆專賣',
    city: '台北市',
    region: 'north',
    area: '大同區延平北路二段（大稻埕黑美人大酒家舊址）',
    station: '捷運北門站／大橋頭站（步行 8 分）',
    countries: ['JP', 'US', 'KR', 'HK'],
    flags: ['🇯🇵', '🇺🇸', '🇰🇷', '🇭🇰'],
    signature: '阿里山／古坑／花蓮瑞穗台灣莊園手沖咖啡、濾掛禮盒',
    priceHint: 'NT$ 200–360',
    peakHours: '13:00–18:00',
    whyForeignersLove: '專賣 100% 台灣本土各產區精品咖啡豆，坐落於 1930 年代大稻埕巴洛克建築內，日歐美旅人常順手採購台灣豆當伴手禮。',
    keywords: ['森高砂咖啡', '森高砂', 'san formosan'],
    googleQuery: '森高砂咖啡館 大稻埕',
    igTag: '森高砂咖啡館',
    naverQuery: '타이베이 산포모산 커피',
    tabelogQuery: '森高砂咖啡館 台北'
  },
  {
    id: 'shop-cafe-in',
    name: 'CAFE!N 硬咖啡（衡陽／民權潮流旗艦）',
    enName: 'CAFE!N',
    category: 'cafe',
    categoryLabel: '☕ 潮牌極簡咖啡',
    city: '台北市',
    region: 'north',
    area: '中正區衡陽路／中山區民權西路',
    station: '捷運西門站／民權西路站（步行 3 分）',
    countries: ['KR', 'HK', 'SEA', 'JP'],
    flags: ['🇰🇷', '🇭🇰', '🇹🇭', '🇯🇵'],
    signature: '冠軍黑咖啡、燕麥拿鐵、蜷尾家聯名吐司與跨界潮牌聯名杯',
    priceHint: 'NT$ 95–180',
    peakHours: '09:00–15:00',
    whyForeignersLove: '純白極簡空間結合三麗鷗／國際插畫家限定聯名，韓國、港澳與泰國年輕旅人最愛早上外帶拍 IG 限動。',
    keywords: ['cafe!n', 'cafein', '硬咖啡'],
    googleQuery: 'CAFE!N 硬咖啡 台北',
    igTag: 'cafeintw',
    naverQuery: '타이베이 카페인 커피',
    tabelogQuery: 'CAFE!N 台北'
  },
  {
    id: 'shop-qingtian76',
    name: '青田七六（大安區昭和日式古蹟咖啡茶屋）',
    enName: 'Qingtian 76',
    category: 'cafe',
    categoryLabel: '☕ 日式古蹟老宅',
    city: '台北市',
    region: 'north',
    area: '大安區青田街 7 巷 6 號（近永康街）',
    station: '捷運東門站／大安森林公園站（步行 9 分）',
    countries: ['JP', 'HK', 'US', 'KR'],
    flags: ['🇯🇵', '🇭🇰', '🇺🇸', '🇰🇷'],
    signature: '日式庭園午茶、台灣茶與手沖咖啡、和洋定食（入內須著襪）',
    priceHint: 'NT$ 250–500',
    peakHours: '11:30–16:30（建議提前預約）',
    whyForeignersLove: '1931 年台北帝國大學教授宿舍改建，綠意庭院與榻榻米陽光廊道離永康街僅幾步之遙，極受日港歐美慢旅客青睞。',
    keywords: ['青田七六', '青田街', 'qingtian 76', 'qingtian76'],
    googleQuery: '青田七六 台北',
    igTag: '青田七六',
    naverQuery: '타이베이 칭티엔76',
    tabelogQuery: '青田七六 台北'
  },
  {
    id: 'shop-narrow-door-tainan',
    name: '窄門咖啡（台南孔廟 38 公分秘境老屋）',
    enName: 'Narrow Door Cafe',
    category: 'cafe',
    categoryLabel: '☕ 秘境老宅咖啡',
    city: '台南市',
    region: 'south',
    area: '中西區南門路（孔廟正對面）',
    station: '台鐵台南站轉公車／步行 15 分',
    countries: ['JP', 'HK', 'US', 'SEA'],
    flags: ['🇯🇵', '🇭🇰', '🇺🇸', '🇸🇬'],
    signature: '窄門特調咖啡、老屋二樓窗邊俯瞰孔廟樹蔭',
    priceHint: 'NT$ 160–280',
    peakHours: '13:00–17:30',
    whyForeignersLove: '須側身穿越僅 38 公分寬的紅磚窄巷才能登上二樓百年老宅，是日本旅遊雜誌《るるぶ／HANAKO》介紹台南的定番名店。',
    keywords: ['窄門咖啡', 'narrow door cafe', '窄門'],
    googleQuery: '窄門咖啡 台南',
    igTag: '窄門咖啡',
    naverQuery: '타이난 좁은문 카페',
    tabelogQuery: '窄門咖啡 台南'
  },
  {
    id: 'shop-takao-ginza',
    name: '銀座聚場 House of Takao（高雄鹽埕昭和商場咖啡）',
    enName: 'House of Takao',
    category: 'cafe',
    categoryLabel: '☕ 老商場預約咖啡',
    city: '高雄市',
    region: 'south',
    area: '鹽埕區五福四路（高雄銀座國際商場內）',
    station: '高捷鹽埕埔站 2 號出口（步行 4 分）',
    countries: ['JP', 'HK', 'US'],
    flags: ['🇯🇵', '🇭🇰', '🇺🇸'],
    signature: '手沖單品咖啡、手作肉桂捲與老拱廊建築空間',
    priceHint: 'NT$ 200–320（採預約制為主）',
    peakHours: '13:00–18:00（週五至週日）',
    whyForeignersLove: '藏身 1936 年高雄第一座百貨拱廊商場內，近年屢登日本與港澳設計媒體，是造訪駁二與鹽埕的必訪特色秘境店。',
    keywords: ['銀座聚場', 'house of takao', '高雄銀座'],
    googleQuery: '銀座聚場 高雄鹽埕',
    igTag: '銀座聚場',
    naverQuery: '가오슝 긴자 찻집 카페',
    tabelogQuery: '銀座聚場 高雄'
  },

  // ---------- 🍵 台灣茶樓 ＆ 百年茶行 (6 間) ----------
  {
    id: 'shop-amei-teahouse',
    name: '九份阿妹茶樓（山海燈籠地標茶館）',
    enName: 'A-MEI Tea House',
    category: 'tea',
    categoryLabel: '🍵 景觀茶樓',
    city: '新北市',
    region: 'north',
    area: '瑞芳區九份豎崎路 20 號',
    station: '台鐵瑞芳站轉公車 788/965 至九份老街',
    countries: ['JP', 'KR', 'US', 'HK', 'SEA'],
    flags: ['🇯🇵', '🇰🇷', '🇺🇸', '🇹🇭'],
    signature: '台灣高山烏龍熱茶組（附茶梅、綠豆糕、芝麻酥）',
    priceHint: 'NT$ 300／人',
    peakHours: '16:30–20:00（點燈夜景尖峰）',
    whyForeignersLove: '紅燈籠木造階梯建築享譽全球，是日韓歐美與東南亞旅客造訪九份必拍與體驗台灣功夫茶的第一名地標茶館。',
    keywords: ['阿妹茶樓', 'a-mei tea', 'amei tea', '阿妹茶酒館', '아메이찻집', 'あめおちゃ'],
    googleQuery: '阿妹茶樓 九份',
    igTag: 'ameiteahouse',
    naverQuery: '지우펀 아메이찻집',
    tabelogQuery: '阿妹茶樓 九份'
  },
  {
    id: 'shop-yonshin-tea',
    name: '永心鳳茶（微風信義／中山新台式茶沙龍）',
    enName: 'Yonshin Tea & Cake',
    category: 'tea',
    categoryLabel: '🍵 時髦台茶餐酒',
    city: '台北市',
    region: 'north',
    area: '信義區微風信義 3F ／ 中山新光南西',
    station: '捷運市政府站 3 號出口／中山站',
    countries: ['JP', 'HK', 'KR', 'US'],
    flags: ['🇯🇵', '🇭🇰', '🇰🇷', '🇺🇸'],
    signature: '高腳杯冷泡紅玉／金萱茶、剝皮辣椒雞湯、台茶千層蛋糕',
    priceHint: 'NT$ 350–550',
    peakHours: '12:00–14:30 ＆ 18:00–20:30',
    whyForeignersLove: '用香檳高腳杯喝台灣頂級冷泡茶配時髦台菜與千層蛋糕，復古洋派空間深獲日本女性旅人與港澳潮客喜愛。',
    keywords: ['永心鳳茶', 'yonshin tea', 'yonshin'],
    googleQuery: '永心鳳茶 微風信義',
    igTag: 'yonshintea',
    naverQuery: '타이베이 영심봉차',
    tabelogQuery: '永心鳳茶 台北'
  },
  {
    id: 'shop-chun-shui-tang',
    name: '春水堂創始店（台中四維街珍珠奶茶發源地）',
    enName: 'Chun Shui Tang Original Store',
    category: 'tea',
    categoryLabel: '🍵 珍奶發源名店',
    city: '台中市',
    region: 'central',
    area: '西區四維街 30 號（台北多區亦有分店）',
    station: '台鐵台中站轉公車 10 分（近台中州廳）',
    countries: ['JP', 'US', 'KR', 'HK', 'SEA'],
    flags: ['🇯🇵', '🇺🇸', '🇰🇷', '🇭🇰'],
    signature: '元祖冰珍珠奶茶、功夫麵、頂級烏魚子／招牌滷豆干',
    priceHint: 'NT$ 200–380',
    peakHours: '11:30–14:30 ＆ 17:30–20:00',
    whyForeignersLove: '全球公認珍珠奶茶發源地，日本與歐美旅客專程赴台中創始店朝聖「世界第一杯珍珠奶茶」的歷史起點。',
    keywords: ['春水堂', 'chun shui tang', '春水堂創始店', '춘수당'],
    googleQuery: '春水堂 創始店 台中四維街',
    igTag: 'chunshuitang',
    naverQuery: '타이중 춘수당 본점',
    tabelogQuery: '春水堂 台中'
  },
  {
    id: 'shop-lin-hua-tai',
    name: '林華泰茶行（大稻埕 1883 百年批發茶行）',
    enName: 'Lin Hua Tai Tea Co.',
    category: 'tea',
    categoryLabel: '🍵 百年老字號茶行',
    city: '台北市',
    region: 'north',
    area: '大同區重慶北路二段 193 號',
    station: '捷運大橋頭站 1 號出口（步行 5 分）',
    countries: ['JP', 'HK', 'US', 'KR'],
    flags: ['🇯🇵', '🇭🇰', '🇺🇸', '🇰🇷'],
    signature: '凍頂烏龍、東方美人茶、文山包種茶、蜜香紅茶（依價位秤重現包）',
    priceHint: 'NT$ 300–1,200／罐（批發實惠價）',
    peakHours: '10:00–17:30',
    whyForeignersLove: '1883 年創立至今的台北最老茶行，成排大鋁桶茶葉香氣撲鼻、價格公開透明且支援日英語接待，日客買茶首選。',
    keywords: ['林華泰茶行', '林華泰', 'lin hua tai', 'リンホアタイ'],
    googleQuery: '林華泰茶行 台北',
    igTag: '林華泰茶行',
    naverQuery: '타이베이 린화타이 차',
    tabelogQuery: '林華泰茶行 台北'
  },
  {
    id: 'shop-yao-yang-tea',
    name: '嶢陽茶行（百年精裝台灣茶名店）',
    enName: 'Yao Yang Tea',
    category: 'tea',
    categoryLabel: '🍵 精品伴手禮茶行',
    city: '台北市',
    region: 'north',
    area: '中山區長春路旗艦店 ／ 台北 101 專櫃',
    station: '捷運中山站／松江南京站（步行 7 分）',
    countries: ['JP', 'US', 'HK', 'SEA'],
    flags: ['🇯🇵', '🇺🇸', '🇭🇰', '🇸🇬'],
    signature: '花罐精裝阿里山烏龍、桂花烏龍、炭焙鐵觀音禮盒',
    priceHint: 'NT$ 450–1,500',
    peakHours: '11:00–19:00',
    whyForeignersLove: '精緻東方花卉鐵罐包裝搭配試飲服務，深獲日本商務客與歐美旅人購買高質感台灣茶禮盒。',
    keywords: ['嶢陽茶行', '嶢陽', 'yao yang tea'],
    googleQuery: '嶢陽茶行 長春旗艦店',
    igTag: '嶢陽茶行',
    naverQuery: '타이베이 야오양 차',
    tabelogQuery: '嶢陽茶行 台北'
  },
  {
    id: 'shop-maokong-yaoyue',
    name: '貓空邀月茶坊（24 小時山林夜景茶館）',
    enName: 'Yao Yue Teahouse Maokong',
    category: 'tea',
    categoryLabel: '🍵 山景茶館',
    city: '台北市',
    region: 'north',
    area: '文山區指南路三段（貓空纜車山區）',
    station: '貓空纜車貓空站（步行／小公車約 10 分）',
    countries: ['US', 'HK', 'JP', 'SEA'],
    flags: ['🇺🇸', '🇭🇰', '🇯🇵', '🇸🇬'],
    signature: '木柵正欉鐵觀音現泡茶具組、茶葉炒飯、茶油麵線',
    priceHint: 'NT$ 250–450',
    peakHours: '17:00–23:00（看夕陽與台北盆地夜景）',
    whyForeignersLove: '全年無休 24 小時營業的茶園露天茶席，歐美背包客與港澳自由行最愛搭水晶貓纜上山徹夜泡茶賞夜景。',
    keywords: ['邀月茶坊', '貓空茶館', 'yao yue', 'maokong tea'],
    googleQuery: '邀月茶坊 貓空',
    igTag: '邀月茶坊',
    naverQuery: '타이베이 마오콩 야오웨 찻집',
    tabelogQuery: '邀月茶坊 貓空'
  },

  // ---------- 🛍️ 文創選物 ＆ 特色必逛名店 (8 間) ----------
  {
    id: 'shop-lai-hao',
    name: '來好 LAI HAO（永康街台灣風格禮物選物店）',
    enName: 'LAI HAO Taiwan Gift Shop',
    category: 'select',
    categoryLabel: '🛍️ 台灣文創選物',
    city: '台北市',
    region: 'north',
    area: '大安區永康街 6 巷 11 號（鄰近鼎泰豐）',
    station: '捷運東門站 5 號出口（步行 3 分）',
    countries: ['JP', 'KR', 'HK', 'US', 'SEA'],
    flags: ['🇯🇵', '🇰🇷', '🇭🇰', '🇺🇸'],
    signature: '台灣花磚杯墊、茄芷袋設計款、台灣啤酒造型襪、茶葉禮盒',
    priceHint: 'NT$ 150–1,000（支援滿 NT$2,000 退稅）',
    peakHours: '12:00–20:30（日韓客密度最高）',
    whyForeignersLove: '被日韓旅遊書譽為「台北最好買的台灣味選物店」，集結全台原創設計師雜貨與質感伴手禮，語言友善好逛。',
    keywords: ['來好', 'lai hao', 'laihao', 'ライハオ', '라이하오'],
    googleQuery: '來好 LAI HAO 永康街',
    igTag: 'laihao_tw',
    naverQuery: '타이베이 라이하오 기념품',
    tabelogQuery: '來好 LAI HAO 台北'
  },
  {
    id: 'shop-gaojian-bucket',
    name: '高建桶店（迪化街茄芷袋 ＆ 百年竹木器具名店）',
    enName: 'Gao Jian Bucket Shop',
    category: 'select',
    categoryLabel: '🛍️ 迪化街必逛名店',
    city: '台北市',
    region: 'north',
    area: '大同區迪化街一段 204 號',
    station: '捷運大橋頭站 1 號出口（步行 7 分）',
    countries: ['JP', 'KR', 'HK', 'US'],
    flags: ['🇯🇵', '🇰🇷', '🇭🇰', '🇺🇸'],
    signature: '台灣 LV「漁師網茄芷袋」（全尺寸色系）、手工蒸籠與竹編籃',
    priceHint: 'NT$ 40–350',
    peakHours: '10:30–17:30（日本觀光客排隊熱區）',
    whyForeignersLove: '日本旅遊界稱為「漁師網バッグ（漁夫網袋）」聖地，門口掛滿繽紛台式茄芷袋與蒸籠，幾乎每位日客都會帶 3–5 個回國。',
    keywords: ['高建桶店', '茄芷袋', '漁師網', 'gao jian', '高建'],
    googleQuery: '高建桶店 迪化街',
    igTag: '高建桶店',
    naverQuery: '타이베이 디화제 가오젠',
    tabelogQuery: '高建桶店 台北'
  },
  {
    id: 'shop-good-chos',
    name: '好丘 Good Cho\'s（四四南村眷村貝果 ＆ 台灣好物）',
    enName: 'Good Cho\'s Four Four South Village',
    category: 'select',
    categoryLabel: '🛍️ 眷村選物＆貝果',
    city: '台北市',
    region: 'north',
    area: '信義區松勤街 54 號（四四南村內）',
    station: '捷運台北 101／世貿站 2 號出口（步行 4 分）',
    countries: ['JP', 'HK', 'US', 'KR'],
    flags: ['🇯🇵', '🇭🇰', '🇺🇸', '🇰🇷'],
    signature: '地瓜乳酪／桂花紫薯手工貝果、台灣在地文創選物與老眷村拍台北 101',
    priceHint: 'NT$ 80–320',
    peakHours: '11:00–17:30（週末創意市集最熱鬧）',
    whyForeignersLove: '緊鄰台北 101 的歷史紅磚眷村，結合台灣特色食材手工貝果與嚴選在地選物店，拍完 101 必順遊。',
    keywords: ['好丘', 'good cho', '四四南村'],
    googleQuery: '好丘 Good Chos 四四南村',
    igTag: 'goodchos_tw',
    naverQuery: '타이베이 사사남촌 굿초스',
    tabelogQuery: '好丘 台北'
  },
  {
    id: 'shop-illumination-books',
    name: '浮光書店 IlluminationBooks（赤峰街老宅獨立書店＆咖啡）',
    enName: 'IlluminationBooks Taipei',
    category: 'select',
    categoryLabel: '🛍️ 獨立書店＆老宅咖啡',
    city: '台北市',
    region: 'north',
    area: '大同區赤峰街 47 巷 16 號 2 樓',
    station: '捷運雙連站 1 號出口（步行 3 分）／中山站',
    countries: ['JP', 'HK', 'US', 'KR'],
    flags: ['🇯🇵', '🇭🇰', '🇺🇸', '🇰🇷'],
    signature: '70 年老屋天井獨立書店、人文電影攝影選書、手沖咖啡與手作司康',
    priceHint: '低消 1 杯飲品（約 NT$ 160–240）',
    peakHours: '13:00–19:00（週末午後常滿座）',
    whyForeignersLove: '由 70 年老打鐵街民宅改建的純白天井書店咖啡館，屢獲日港設計雜誌與歐美獨立旅遊誌專文推薦，是赤峰街最具靈魂的文化地標。',
    keywords: ['浮光書店', 'illuminationbooks', '赤峰街書店'],
    googleQuery: '浮光書店 赤峰街',
    igTag: 'illuminationbooks',
    naverQuery: '타이베이 치펑제 독립서점 카페',
    tabelogQuery: '浮光書店 台北'
  },
  {
    id: 'shop-xiaoqi-chifeng',
    name: '小器生活道具（赤峰街質感器物選物名店）',
    enName: 'Xiaoqi +g Chifeng',
    category: 'select',
    categoryLabel: '🛍️ 生活器物選物',
    city: '台北市',
    region: 'north',
    area: '大同區赤峰街 29 號（中山南西商圈）',
    station: '捷運中山站 4 號出口（步行 4 分）',
    countries: ['JP', 'HK', 'KR'],
    flags: ['🇯🇵', '🇭🇰', '🇰🇷'],
    signature: '台灣原創啤酒玻璃杯、日本工藝餐具與赤峰街老宅文青選物',
    priceHint: 'NT$ 250–1,200',
    peakHours: '13:00–20:00',
    whyForeignersLove: '赤峰街文青商圈最具代表性的器物選物店，搭配周邊古著店、獨立書店與咖啡館，是港澳日韓青年必逛街區。',
    keywords: ['小器生活', '小器', '赤峰街', 'xiaoqi', 'chifeng'],
    googleQuery: '小器生活道具 赤峰街',
    igTag: 'xiaoqi_life',
    naverQuery: '타이베이 중산 치펑제 소품샵',
    tabelogQuery: '小器生活 台北'
  },
  {
    id: 'shop-eslite-songyan',
    name: '誠品生活松菸（24 小時旗艦書店 ＆ 台灣設計品牌）',
    enName: 'Eslite Spectrum Songyan 24H',
    category: 'select',
    categoryLabel: '🛍️ 24H 書店＆文創',
    city: '台北市',
    region: 'north',
    area: '信義區菸廠路 88 號（松山文創園區內）',
    station: '捷運國父紀念館站 5 號出口（步行 7 分）',
    countries: ['HK', 'JP', 'US', 'KR', 'SEA'],
    flags: ['🇭🇰', '🇯🇵', '🇺🇸', '🇸🇬'],
    signature: '24 小時不打烊誠品書店、黑膠音樂館、手作吹玻璃與台灣原創設計服飾',
    priceHint: '全館多店支援外籍退稅',
    peakHours: '14:00–22:00（深夜 24H 書店亦多外籍旅人）',
    whyForeignersLove: '伊東豊雄設計建築，接棒 24 小時誠品書店地標，能一次買齊台灣文創、黑膠、茶具與設計服飾並享受雨天室內漫遊。',
    keywords: ['誠品松菸', '誠品生活松菸', 'eslite songyan', 'eslite'],
    googleQuery: '誠品生活松菸 24小時',
    igTag: 'eslitespectrum',
    naverQuery: '타이베이 성품서점 송산',
    tabelogQuery: '誠品生活松菸 台北'
  },
  {
    id: 'shop-inblooom',
    name: '印花樂 inBlooom（大稻埕台灣老花布設計名店）',
    enName: 'inBlooom Dadaocheng',
    category: 'select',
    categoryLabel: '🛍️ 台灣印花設計店',
    city: '台北市',
    region: 'north',
    area: '大同區民樂街 28 號（迪化街旁）',
    station: '捷運北門站 3 號出口（步行 8 分）',
    countries: ['JP', 'HK', 'US', 'SEA'],
    flags: ['🇯🇵', '🇭🇰', '🇺🇸', '🇸🇬'],
    signature: '台灣八哥／老磁磚／海棠花窗印花帆布包、餐墊與手作絹印 DIY',
    priceHint: 'NT$ 250–1,200',
    peakHours: '11:00–18:00',
    whyForeignersLove: '把台灣老花磚、鐵窗花與台灣八哥轉化為高質感布包與杯袋，連年入選日本與香港大稻埕必逛選物清單。',
    keywords: ['印花樂', 'inblooom'],
    googleQuery: '印花樂 大稻埕',
    igTag: 'inblooom',
    naverQuery: '타이베이 인블룸 디화제',
    tabelogQuery: '印花樂 台北'
  },
  {
    id: 'shop-hayashi-tainan',
    name: '台南林百貨（1932 昭和復古文創百貨 ＆ 頂樓神社）',
    enName: 'Hayashi Department Store',
    category: 'select',
    categoryLabel: '🛍️ 古蹟文創百貨',
    city: '台南市',
    region: 'south',
    area: '中西區忠義路二段 63 號',
    station: '台鐵台南站（步行 15 分或搭公車 5 分）',
    countries: ['JP', 'HK', 'US', 'KR'],
    flags: ['🇯🇵', '🇭🇰', '🇺🇸', '🇰🇷'],
    signature: '台南限定文創選物、指針式古董電梯、頂樓昭和鳥居神社與奉茶伴手禮',
    priceHint: '免費入館 ‧ 館內支援退稅',
    peakHours: '13:00–20:00',
    whyForeignersLove: '台灣僅存最古老的昭和摩登百貨，保留二次大戰彈孔與頂樓神社，集結台南最精選工藝與特色伴手禮。',
    keywords: ['林百貨', 'hayashi department', 'ハヤシ百貨店'],
    googleQuery: '林百貨 台南',
    igTag: 'hayashidepartmentstore',
    naverQuery: '타이난 하야시 백화점',
    tabelogQuery: '林百貨 台南'
  },

  // ---------- 🥐 排隊甜點、冰品 ＆ 伴手禮名店 (7 間) ----------
  {
    id: 'shop-latelier-lotus',
    name: '甜滿 L\'Atelier Lotus（永康街韓客最狂排隊牛軋餅）',
    enName: 'L\'Atelier Lotus Nougat Cracker',
    category: 'bakery',
    categoryLabel: '🥐 韓客瘋搶名店',
    city: '台北市',
    region: 'north',
    area: '大安區永康街 31 巷 10 號',
    station: '捷運東門站 5 號出口（步行 4 分）',
    countries: ['KR', 'HK', 'JP', 'SEA'],
    flags: ['🇰🇷', '🇭🇰', '🇯🇵', '🇸🇬'],
    signature: '香蔥牛軋餅（手工現夾不黏牙，上午常開門即完售）',
    priceHint: 'NT$ 220／盒（現場限購）',
    peakHours: '08:30–10:30（開門前即大排長龍）',
    whyForeignersLove: '韓國 Naver 與 YouTube 譽為「來台北一定要搶到的第一名牛軋餅」，每天早上店門口九成以上都是韓國與港澳旅客。',
    keywords: ['甜滿', 'atelier lotus', '拉提耶', '라뜰리에 루터스', '누가크래커'],
    googleQuery: '甜滿 L Atelier Lotus 永康街',
    igTag: 'latelierlotus',
    naverQuery: '타이베이 라뜰리에 루터스 누가크래커',
    tabelogQuery: 'L Atelier Lotus 台北'
  },
  {
    id: 'shop-chiate-bakery',
    name: '佳德鳳梨酥（南京三民排隊始祖名店）',
    enName: 'Chia Te Bakery',
    category: 'bakery',
    categoryLabel: '🥐 排隊伴手禮',
    city: '台北市',
    region: 'north',
    area: '松山區南京東路五段 88 號',
    station: '捷運南京三民站 2 號出口（步行 3 分）',
    countries: ['KR', 'HK', 'JP', 'SEA', 'US'],
    flags: ['🇰🇷', '🇭🇰', '🇯🇵', '🇸🇬'],
    signature: '原味鳳梨酥、蔓越莓鳳梨酥、蔥軋餅、太陽餅',
    priceHint: 'NT$ 480–580／12入盒',
    peakHours: '09:30–18:00（全日排隊不斷）',
    whyForeignersLove: '台北鳳梨酥金賞始祖，外皮奶香酥鬆、內餡香甜不膩，是韓國、港澳與星馬旅客扛整箱回國的定番名店。',
    keywords: ['佳德鳳梨酥', '佳德', 'chia te', 'chiate', '치아더'],
    googleQuery: '佳德鳳梨酥 台北南京東路',
    igTag: 'chiatebakery',
    naverQuery: '타이베이 치아더 펑리수',
    tabelogQuery: '佳德鳳梨酥 台北'
  },
  {
    id: 'shop-sunnyhills',
    name: '微熱山丘 SunnyHills（民生公園奉茶土鳳梨酥體驗店）',
    enName: 'SunnyHills Taipei',
    category: 'bakery',
    categoryLabel: '🥐 奉茶名店',
    city: '台北市',
    region: 'north',
    area: '松山區民生東路五段 36 巷（富錦街綠蔭帶）',
    station: '捷運南京三民站／松山機場站（步行 12 分）',
    countries: ['JP', 'US', 'HK', 'SEA'],
    flags: ['🇯🇵', '🇺🇸', '🇭🇰', '🇸🇬'],
    signature: '免費招待一整顆土鳳梨酥＋現泡烏龍茶、蘋果酥',
    priceHint: 'NT$ 550／10入禮盒',
    peakHours: '11:00–17:00',
    whyForeignersLove: '進店即免費奉上一整塊土鳳梨酥與熱烏龍茶的台灣待客款待體驗，讓日本與歐美旅人讚不絕口並順遊富錦街咖啡圈。',
    keywords: ['微熱山丘', 'sunnyhills', 'サニーヒルズ', '써니힐'],
    googleQuery: '微熱山丘 SunnyHills 台北民生公園',
    igTag: 'sunnyhills_tw',
    naverQuery: '타이베이 써니힐 펑리수',
    tabelogQuery: '微熱山丘 台北'
  },
  {
    id: 'shop-okura-the-nine',
    name: '大倉久和 The Nine 烘焙坊（日客指定復古牛軋糖）',
    enName: 'The Nine Bakery Okura Prestige',
    category: 'bakery',
    categoryLabel: '🥐 飯店精品伴手禮',
    city: '台北市',
    region: 'north',
    area: '中山區南京東路一段 9 號 1 樓',
    station: '捷運中山站 3 號出口（步行 4 分）',
    countries: ['JP', 'HK', 'KR'],
    flags: ['🇯🇵', '🇭🇰', '🇰🇷'],
    signature: '復古花紋單顆包裝牛奶／抹茶／夏威夷豆牛軋糖、鳳梨酥禮盒',
    priceHint: 'NT$ 520–850／盒',
    peakHours: '10:30–18:30',
    whyForeignersLove: '每個牛軋糖皆有不同復古台灣圖騰包裝紙，顏值與奶香兼具，長年在日本「台北お土産排行榜」穩居前三名。',
    keywords: ['大倉久和', 'the nine', 'okura nougat', 'オークラ ヌガー'],
    googleQuery: '大倉久和 The Nine 烘焙坊',
    igTag: 'okuraprestigetaipei',
    naverQuery: '타이베이 오쿠라 호텔 누가',
    tabelogQuery: '大倉久和 The Nine 台北'
  },
  {
    id: 'shop-pinzan-mango',
    name: '冰讚 Pinzan（雙連站季節限定新鮮愛文芒果雪花冰）',
    enName: 'Pinzan Mango Shaved Ice',
    category: 'bakery',
    categoryLabel: '🥐 傳奇排隊冰店',
    city: '台北市',
    region: 'north',
    area: '大同區雙連街 2 號（寧夏夜市旁）',
    station: '捷運雙連站 2 號出口（步行 3 分）',
    countries: ['JP', 'KR', 'HK', 'SEA'],
    flags: ['🇯🇵', '🇰🇷', '🇭🇰', '🇸🇬'],
    signature: '新鮮現切愛文芒果雪花冰（僅每年 4–10 月產季營業）＋手工布丁',
    priceHint: 'NT$ 190–220',
    peakHours: '12:00–17:30（產季大排長龍）',
    whyForeignersLove: '堅持只在台灣愛文芒果產季開業，店內超過八成客人是日本與韓國自由行旅人，被譽為台北第一名芒果冰。',
    keywords: ['冰讚', 'pinzan', 'ピンザン', '빙잔'],
    googleQuery: '冰讚 Pinzan 雙連',
    igTag: '冰讚',
    naverQuery: '타이베이 빙잔 망고빙수',
    tabelogQuery: '冰讚 台北'
  },
  {
    id: 'shop-miyahara-taichung',
    name: '宮原眼科 Miyahara（台中百年紅磚銀行冰淇淋 ＆ 糕餅）',
    enName: 'Miyahara Taichung',
    category: 'bakery',
    categoryLabel: '🥐 台中必訪地標店',
    city: '台中市',
    region: 'central',
    area: '中區中山路 20 號（台中車站前）',
    station: '台鐵台中站（步行 3 分）',
    countries: ['JP', 'KR', 'HK', 'US', 'SEA'],
    flags: ['🇯🇵', '🇰🇷', '🇭🇰', '🇸🇬'],
    signature: '60 種口味台灣茶／巧克力冰淇淋＋整塊乳酪蛋糕配料、唱片書本包裝鳳梨酥',
    priceHint: 'NT$ 180–450',
    peakHours: '11:00–19:00',
    whyForeignersLove: '1927 年日治眼科診所改造成哈利波特風格挑高圖書館空間，是外國旅客造訪台中辨識度最高的排隊名店。',
    keywords: ['宮原眼科', 'miyahara', '미야하라', '宮原'],
    googleQuery: '宮原眼科 台中',
    igTag: 'miyahara1927',
    naverQuery: '타이중 미야하라 아이스크림',
    tabelogQuery: '宮原眼科 台中'
  },
  {
    id: 'shop-ninao-tainan',
    name: '蜷尾家甘味処 NINAO（台南正興街世界獎項霜淇淋）',
    enName: 'NINAO Gelato Tainan',
    category: 'bakery',
    categoryLabel: '🥐 台南人氣霜淇淋',
    city: '台南市',
    region: 'south',
    area: '中西區正興街 92 號',
    station: '台鐵台南站轉公車（國華正興商圈）',
    countries: ['JP', 'HK', 'KR', 'SEA'],
    flags: ['🇯🇵', '🇭🇰', '🇰🇷', '🇸🇬'],
    signature: '每日限定 2 種台灣味霜淇淋（麵茶、鐵觀音、日月潭紅茶、海鹽牛乳）',
    priceHint: 'NT$ 100–130',
    peakHours: '13:00–18:30（抽號碼牌）',
    whyForeignersLove: '曾獲世界義式冰淇淋大賽亞軍並紅回東京設點，老木屋立食街景與台灣茶口味是台南散策必拍甜品店。',
    keywords: ['蜷尾家', 'ninao', 'ニナオ'],
    googleQuery: '蜷尾家 台南正興街',
    igTag: 'ninaogelato',
    naverQuery: '타이난 니나오 아이스크림',
    tabelogQuery: '蜷尾家 台南'
  }
];

function buildForeignerFavoriteShops(posts = []) {
  const safePosts = Array.isArray(posts) ? posts : [];
  return FOREIGNER_FAVORITE_SHOPS.map((shop) => {
    const matchedPostIds = [];
    const seenAuthors = new Set();
    for (const p of safePosts) {
      const hay = `${p.title || ''} ${p.matchText || p.text || ''} ${p.translatedText || ''}`;
      const hayLow = hay.toLowerCase();
      let hit = false;
      for (const kw of shop.keywords || []) {
        const kLow = String(kw || '').toLowerCase();
        if (!kLow) continue;
        if (/^[a-z0-9\s!'.-]+$/i.test(kLow)) {
          const esc = kLow.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          if (new RegExp(`\\b${esc}\\b`, 'i').test(hayLow)) { hit = true; break; }
        } else if (hayLow.includes(kLow)) {
          hit = true;
          break;
        }
      }
      if (hit) {
        const aKey = String(p.author?.id || p.author?.handle || p.id || '').toLowerCase();
        if (aKey && seenAuthors.has(aKey)) continue;
        if (aKey) seenAuthors.add(aKey);
        if (p.id) matchedPostIds.push(p.id);
      }
    }
    return {
      ...shop,
      liveMentions: matchedPostIds.length,
      matchedPostIds: matchedPostIds.slice(0, 6)
    };
  });
}

// ============================================================================
// 五之三、外國人最愛入住台灣 TOP 24 真實飯店／設計旅店／青旅 ＋ 六大訂房網實評彙整
// ============================================================================

const FOREIGNER_HOTEL_SHOWCASE = [
  {
    id: 'hotel-solaria-ximen',
    name: '索拉利亞西鐵飯店台北西門',
    enName: 'Solaria Nishitetsu Hotel Taipei Ximen',
    tier: 'jp_chain',
    tierLabel: '🇯🇵 日系新開幕',
    zoneId: 'stay-ximen',
    city: '台北市',
    region: 'north',
    address: '萬華區中華路一段 88 號',
    station: '捷運西門站 6 號出口步行 4 分',
    airportRoute: '日間：機捷 A12/A13→A1 轉北捷 1 站（約 50 分）｜深夜：國光 1819 至北車轉計程車 6 分',
    priceRangeTwd: 'NT$ 3,800–6,500／晚',
    ratingBenchmark: 'Agoda 9.0+ ‧ Booking 9.0 ‧ Google 4.6★',
    countries: ['JP', 'KR', 'HK', 'SEA'],
    flags: ['🇯🇵', '🇰🇷', '🇭🇰', '🇸🇬'],
    whyForeignersLove: '2023 年全新開幕的日本西鐵集團飯店，6 樓大廳視野佳、房間隔音優異並附 6 樓自助洗衣烘衣房與免費製冰機，是日韓與港澳自由行指名率飆升最快的西門新王牌。',
    praisePoints: ['6 樓挑高大廳落地窗與免費迎賓咖啡茶飲、自助行李寄放空間寬敞', '全館配備 TOTO 免治馬桶與乾濕分離衛浴', '多語櫃檯（日／英／韓溝通無礙），6 樓設有投幣自助洗衣烘衣機與免費製冰機'],
    watchoutPoints: ['自助洗衣機與烘衣機為投幣付費（洗衣約 NT$ 50／烘衣約 NT$ 10）；熱門連假房價漲幅較大', '部分標準雙人房走道空間較緊湊，同時攤開兩咖 28 吋行李箱須收折'],
    roomTips: '優先挑選 14 樓以上「面中華路高樓層景觀房」，採光佳且遠離西門徒步區低樓層人聲。',
    keywords: ['索拉利亞', 'solaria', 'nishitetsu', 'ソラリア', '솔라리아']
  },
  {
    id: 'hotel-sotetsu-ximen',
    name: '相鐵飯店台北西門',
    enName: 'Sotetsu Grand Fresa Taipei Ximen',
    tier: 'jp_chain',
    tierLabel: '🇯🇵 日系出口直達',
    zoneId: 'stay-ximen',
    city: '台北市',
    region: 'north',
    address: '中正區中華路一段 57 號',
    station: '捷運西門站 3 號出口步行 1 分（直達）',
    airportRoute: '日間：機捷 A1 轉板南線 1 站即達（約 48 分）｜深夜：機場排班計程車約 42 分直達門口',
    priceRangeTwd: 'NT$ 3,600–6,200／晚',
    ratingBenchmark: 'Agoda 9.1 ‧ Booking 9.1 ‧ Google 4.6★',
    countries: ['JP', 'KR', 'HK', 'SEA'],
    flags: ['🇯🇵', '🇰🇷', '🇭🇰', '🇸🇬'],
    whyForeignersLove: '2024 年開幕即橫掃 Agoda 與日本樂天好評，全館導入日本良水工房淨水系統與自助報到機，出捷運 3 號出口 1 分鐘到門口。',
    praisePoints: ['出捷運站 1 分鐘即達且免過馬路，雨天拖行李超輕鬆', '全館採用良水工房過濾水，洗澡與刷牙水質細滑深受日韓客好評', '大廳備有茶包、咖啡與保養品自助區且設有連通房適合親子（註：配合台灣 2025 減塑法規不主動提供一次性牙刷牙膏）'],
    watchoutPoints: ['自助退房尖峰（10:30–11:00）電梯偶爾需候梯 3–5 分鐘', '部分房型僅設淋浴間無浴缸，想泡澡須指定豪華房以上'],
    roomTips: '家庭或 3 人同行直接鎖定「連通房（Connecting Room）」或高樓層邊間雙床房，空間最寬敞。',
    keywords: ['相鐵', 'sotetsu', 'grand fresa', '相鉄', '소테츠']
  },
  {
    id: 'hotel-midtown-richardson',
    name: '德立莊酒店',
    enName: 'Hotel Midtown Richardson',
    tier: 'value_biz',
    tierLabel: '💰 韓港 CP 值霸主',
    zoneId: 'stay-ximen',
    city: '台北市',
    region: 'north',
    address: '中正區秀山街 4 號',
    station: '捷運西門站 4 號出口步行 2 分',
    airportRoute: '日間：機捷 A1 轉北捷 1 站（約 48 分）｜深夜：國光 1819 至北車步行或短程計程車',
    priceRangeTwd: 'NT$ 2,400–4,600／晚',
    ratingBenchmark: 'Agoda 8.4 ‧ Booking 8.3 ‧ Google 4.2★',
    countries: ['KR', 'HK', 'SEA'],
    flags: ['🇰🇷', '🇭🇰', '🇹🇭', '🇲🇾'],
    whyForeignersLove: '韓國 Naver 與香港討論區曝光度最高的西門大型平價商旅，地點位於西門捷運 4 號出口正旁、樓下即打狗霸火鍋與宵夜商圈。',
    praisePoints: ['緊鄰西門 4 號出口與中山堂，步行至西門町核心與 24H 家樂福極近', '房量充足價格親民，是首訪台北小資族與韓客團體最容易訂到的平價據點', '寄放行李動線流暢，退房後可輕鬆逛街再去機場'],
    watchoutPoints: ['務必看清房型標示：特惠房常為「無窗房」，在意採光請加價選有窗房', '全館房數多，早餐時段與電梯尖峰人潮較密集，隔音屬中等水準'],
    roomTips: '訂房時一定要避開「無窗標準房」，選擇「市景有窗雙床房」體驗差距極大。',
    keywords: ['德立莊', 'midtown richardson', '미드타운 리처드슨', 'ミッドタウン']
  },
  {
    id: 'hotel-cho-ximen',
    name: '町・記憶旅店',
    enName: 'Cho Hotel',
    tier: 'boutique',
    tierLabel: '🎨 懷舊設計好評王',
    zoneId: 'stay-ximen',
    city: '台北市',
    region: 'north',
    address: '萬華區昆明街 119 號',
    station: '捷運西門站 1 號出口步行 5 分',
    airportRoute: '日間：機捷 A1 轉西門站（約 52 分）｜深夜：計程車直達約 45 分',
    priceRangeTwd: 'NT$ 2,600–4,800／晚',
    ratingBenchmark: 'Agoda 8.9 ‧ Booking 9.0 ‧ Google 4.6★',
    countries: ['HK', 'US', 'JP', 'SEA'],
    flags: ['🇭🇰', '🇺🇸', '🇯🇵', '🇸🇬'],
    whyForeignersLove: '結合台灣復古木質與紅磚語彙的設計旅店，交誼廳全天候免費提供台灣泡麵、古早味零食與咖啡，在歐美與香港旅人間口碑極高。',
    praisePoints: ['交誼廳 24H 免費供應台灣泡麵、餅乾零食與茶飲，宵夜黨最愛', '服務人員熱情親切、英文流利，還會提供手繪西門在地美食地圖', '位置鬧中取靜，離阿宗麵線與紅樓酒吧區皆步行可達'],
    watchoutPoints: ['屬老建築改建之精品旅店，基本房坪數偏精巧（約 15–18 平方公尺）', '無附設大型自助式早餐餐廳，建議直接外出體驗台北早餐店'],
    roomTips: '兩人攜帶兩咖大行李建議預訂「豪華雙人房」或「四人家庭房」，走道更從容。',
    keywords: ['町記憶', '町・記憶', 'cho hotel', '초 호텔']
  },
  {
    id: 'hotel-meander-ximen',
    name: '漫步旅店西門館',
    enName: 'Meander Taipei Hostel',
    tier: 'hostel',
    tierLabel: '🎒 歐美獨旅交誼首選',
    zoneId: 'stay-ximen',
    city: '台北市',
    region: 'north',
    address: '萬華區成都路 163 號',
    station: '捷運西門站 6 號出口步行 8 分',
    airportRoute: '日間：機捷 A1 轉西門站步行 8 分｜深夜：國光 1819 至北車轉計程車 7 分',
    priceRangeTwd: 'NT$ 850–2,600／晚',
    ratingBenchmark: 'Agoda 8.9 ‧ Booking 8.9 ‧ Hostelworld 9.2',
    countries: ['US', 'EU', 'JP', 'KR'],
    flags: ['🇺🇸', '🇪🇺', '🇦🇺', '🇯🇵'],
    whyForeignersLove: '歐美與紐澳背包客獨旅台北的第一指名青旅，寬敞工業風交誼廳每週舉辦免費步行導覽與夜市團，極容易結交各國旅伴。',
    praisePoints: ['超大開放式交誼廳與自助廚房，歐美、澳洲與日韓獨旅比例極高', '常態舉辦大稻埕／夜市步行團與社交活動，首次獨旅台灣絕不孤單', '同時提供高隱私單人床位與獨立雙人套房，清潔維護嚴格'],
    watchoutPoints: ['距捷運西門站 6 號出口步行約 8 分鐘，盛夏或大雨拖大行李稍費力', '多人宿舍房偶受室友作息影響，淺眠旅人建議自備耳塞或選獨立套房'],
    roomTips: '想兼顧社交氛圍與睡眠品質，可選「私人衛浴雙人房」同時享用大廳交流空間。',
    keywords: ['漫步旅店', 'meander taipei', 'meander hostel']
  },
  {
    id: 'hotel-caesar-park',
    name: '台北凱撒大飯店',
    enName: 'Caesar Park Taipei',
    tier: 'value_biz',
    tierLabel: '🚇 北車地下直連',
    zoneId: 'stay-taipei-main',
    city: '台北市',
    region: 'north',
    address: '中正區忠孝西路一段 38 號',
    station: '捷運台北車站 M6 出口地下直達（0 分）',
    airportRoute: '日間：機捷 A1 經地下聯通道步行約 8 分免淋雨｜深夜：國光 1819 東三門下車步行 3 分',
    priceRangeTwd: 'NT$ 3,600–6,400／晚',
    ratingBenchmark: 'Agoda 8.5 ‧ Booking 8.4 ‧ Google 4.2★',
    countries: ['JP', 'HK', 'KR', 'SEA'],
    flags: ['🇯🇵', '🇭🇰', '🇰🇷', '🇲🇾'],
    whyForeignersLove: '坐擁全台無敵交通位置——飯店地下室直接連通台北車站捷運 M6 出口、高鐵與台鐵，無論刮風下雨或長輩同行皆零距離轉乘。',
    praisePoints: ['M6 出口直接搭電梯上大廳，台北雨季完全不淋雨，帶長輩與小孩最省心', '步行 3 分鐘即達 24H 國光 1819 機場客運站，搭紅眼班機超方便', '樓下就是美食街與南陽街小吃圈，轉搭高鐵南下台中高雄最快'],
    watchoutPoints: ['屬經典老字號飯店，部分未翻新樓層裝潢較傳統、插座配置偏少', '台北車站地下街出口眾多，初次入住建議直接認明「M6 出口」指標'],
    roomTips: '預訂時優先指定「翻新綺幻／站前套房」或高樓層房型，硬體新穎度明顯更佳。',
    keywords: ['台北凱撒', '凱撒大飯店', 'caesar park taipei', 'シーザーパーク', '시저 파크']
  },
  {
    id: 'hotel-palais-de-chine',
    name: '君品酒店',
    enName: 'Palais de Chine Hotel',
    tier: 'luxury',
    tierLabel: '⭐ 轉運樞紐五星',
    zoneId: 'stay-taipei-main',
    city: '台北市',
    region: 'north',
    address: '大同區承德路一段 3 號（京站時尚廣場樓上）',
    station: '台北車站／京站轉運站直達 ‧ 機捷 A1 步行 5 分',
    airportRoute: '日間：機捷 A1 出站沿聯通道步行 5 分｜深夜：國光 1819 轉運站下車即達',
    priceRangeTwd: 'NT$ 5,800–11,500／晚',
    ratingBenchmark: 'Agoda 8.9 ‧ Booking 8.8 ‧ Google 4.4★',
    countries: ['HK', 'SEA', 'JP', 'US'],
    flags: ['🇭🇰', '🇸🇬', '🇯🇵', '🇺🇸'],
    whyForeignersLove: '歐式古典暗黑美學五星飯店，樓下直通京站百貨與台北轉運站，館內坐擁米其林三星「頤宮」與超高人氣雲軒自助早餐，港澳與星馬高端客最愛。',
    praisePoints: ['直結京站百貨與轉運站，搭高鐵、機捷或長途客運去日月潭／宜蘭一站搞定', '雲軒西餐廳早餐結合台灣名店小點，在港澳與星馬住客評分極高', '館內「頤宮」連年榮獲米其林三星，許多海外饕客專程入住朝聖'],
    watchoutPoints: ['全館走低調奢華暗色燈光風格，習慣超明亮商務照明的旅客可能需適應', '週末房價偏高，建議搭配易遊網或 Agoda 會員早鳥方案'],
    roomTips: '若想品嚐頤宮烤鴨，建議訂房確認後立即請禮賓部代訂 1–2 個月後席次。',
    keywords: ['君品酒店', '君品', 'palais de chine', 'パレデシン', '팔레 드 신', '팔레드쉰', '팔레 드 쉰', 'pale de xin']
  },
  {
    id: 'hotel-star-hostel',
    name: '信星青年旅館',
    enName: 'Star Hostel Taipei Main Station',
    tier: 'hostel',
    tierLabel: '🌿 全球青旅評分王',
    zoneId: 'stay-taipei-main',
    city: '台北市',
    region: 'north',
    address: '大同區華陰街 50 號 4 樓',
    station: '機捷 A1 台北車站步行 6 分 ‧ 北車 Y13 出口 3 分',
    airportRoute: '日間：機捷 A1 步行 6 分直達｜深夜：國光 1819 至北車步行 6 分',
    priceRangeTwd: 'NT$ 900–3,200／晚',
    ratingBenchmark: 'Agoda 9.3 ‧ Booking 9.4 ‧ Google 4.8★',
    countries: ['US', 'EU', 'JP', 'KR', 'HK'],
    flags: ['🇺🇸', '🇯🇵', '🇰🇷', '🇪🇺'],
    whyForeignersLove: '長年稱霸台灣 Agoda／Booking／Hostelworld 青旅榜首！挑高木質溫室植栽大廳宛如北歐咖啡館，還附每日現做免費早餐與超乾淨床位。',
    praisePoints: ['木質日光溫室交誼廳美得像網美咖啡館，免費現做早餐深受各國旅人稱讚', '床位附遮光簾、閱讀燈、大尺寸置物櫃，整潔度媲美四星商旅', '步行 6 分鐘到機捷 A1 預辦登機，回國前託運行李超順路'],
    watchoutPoints: ['因評價極高，雙人獨立套房與週末女性宿舍常提前 3–6 週售罄', '位於商辦大樓 4 樓，夜間由大門刷卡進出須隨身攜帶房卡'],
    roomTips: '不習慣合宿可直接訂館內「木質雙人獨立套房」，以商旅價格享受世界級交誼廳。',
    keywords: ['信星青年旅館', 'star hostel', 'スターホステル', '스타 호스텔']
  },
  {
    id: 'hotel-regent-taipei',
    name: '台北晶華酒店',
    enName: 'Regent Taipei',
    tier: 'luxury',
    tierLabel: '👑 國際名流地標五星',
    zoneId: 'stay-zhongshan',
    city: '台北市',
    region: 'north',
    address: '中山區中山北路二段 39 巷 3 號',
    station: '捷運中山站 3 號出口步行 6 分',
    airportRoute: '日間：機捷 A1 轉計程車 7 分或北捷 1 站｜松山機場 TSA 計程車僅 12 分',
    priceRangeTwd: 'NT$ 6,800–13,500／晚',
    ratingBenchmark: 'Agoda 9.0 ‧ Booking 8.9 ‧ Google 4.5★',
    countries: ['JP', 'US', 'HK', 'KR'],
    flags: ['🇯🇵', '🇺🇸', '🇭🇰', '🇰🇷'],
    whyForeignersLove: '國際巨星、商務領袖與日本高端客來台北的經典首選，樓下即麗晶精品、旁鄰赤峰街與林森商圈，柏麗廳早餐與冠軍牛肉麵名揚海外。',
    praisePoints: ['服務細緻周到（日英多語禮賓頂尖），頂樓露天恆溫泳池與沐蘭 SPA 評價極高', '柏麗廳自助早餐與晶華冠軍清燉／紅燒牛肉麵幾乎是日客必吃清單', '步行即可逛中山南西商圈、赤峰街選物店與欣葉台菜'],
    watchoutPoints: ['距捷運中山站步行約 6–7 分鐘，提重行李建議直接搭計程車往返北車或機場', '熱門展期（如 COMPUTEX）房價翻倍，務必提早鎖房'],
    roomTips: '升等「大班廊（Tai Pan）行政樓層」可享私人管家、全日茶點與傍晚雞尾酒時光。',
    keywords: ['晶華酒店', '晶華', 'regent taipei', 'リージェント台北', '리젠트 타이베이']
  },
  {
    id: 'hotel-okura-prestige',
    name: '大倉久和大飯店',
    enName: 'The Okura Prestige Taipei',
    tier: 'luxury',
    tierLabel: '🇯🇵 日系頂級奢華',
    zoneId: 'stay-zhongshan',
    city: '台北市',
    region: 'north',
    address: '中山區南京東路一段 9 號',
    station: '捷運中山站 3 號出口步行 3 分',
    airportRoute: '日間：機捷 A1 計程車 7 分／松山機場 TSA 計程車 11 分',
    priceRangeTwd: 'NT$ 6,200–11,800／晚',
    ratingBenchmark: 'Agoda 9.1 ‧ Booking 9.1 ‧ Google 4.5★',
    countries: ['JP', 'HK', 'US', 'SEA'],
    flags: ['🇯🇵', '🇭🇰', '🇺🇸', '🇸🇬'],
    whyForeignersLove: '日本御三家名門大倉集團台北旗艦店，每間客房皆為 13 坪起跳大空間並附獨立浴缸與免治馬桶，1 樓 The Nine 鳳梨酥與牛軋糖更是日客掃貨名店。',
    praisePoints: ['客房坪數大、採光佳且每間配獨立日式深浴缸＋歐舒丹／頂級沐浴備品', '頂樓溫水露天泳池可遠眺台北 101，三溫暖設施保養極佳', '1 樓 The Nine 烘焙坊伴手禮不用排長隊就能直接買回房打包'],
    watchoutPoints: ['早餐時段歐風館人潮較旺，建議 08:30 前入座避開排隊', '房價屬高階定位，但換算日本本土同級飯店仍具高度吸引力'],
    roomTips: '偏好高視野可備註「高樓層面南京東路景觀房」，並順手預訂 1 樓牛軋糖禮盒。',
    keywords: ['大倉久和', 'okura prestige', 'オークラプレステージ', '오쿠라 프레스티지']
  },
  {
    id: 'hotel-royal-nikko',
    name: '台北老爺大酒店',
    enName: 'Hotel Royal-Nikko Taipei',
    tier: 'jp_chain',
    tierLabel: '🇯🇵 日旅經典老牌',
    zoneId: 'stay-zhongshan',
    city: '台北市',
    region: 'north',
    address: '中山區中山北路二段 37-1 號',
    station: '捷運中山站 3 號出口步行 4 分',
    airportRoute: '日間：機捷 A1 計程車 7 分／松山機場 TSA 計程車 12 分',
    priceRangeTwd: 'NT$ 4,800–8,800／晚',
    ratingBenchmark: 'Agoda 8.8 ‧ Booking 8.8 ‧ Google 4.4★',
    countries: ['JP', 'HK', 'KR'],
    flags: ['🇯🇵', '🇭🇰', '🇰🇷'],
    whyForeignersLove: '由日本大倉日航酒店集團營運，全程無障礙流利日語接待與經典老爺烘焙坊夏威夷豆牛軋糖，是日本重遊台北熟客與銀髮族最安心的家。',
    praisePoints: ['櫃檯與房務日語流利度冠居台北，日本長輩自由行完全免擔心語言障礙', '老爺烘焙坊夏威夷果仁牛軋糖與鳳梨酥是日本雜誌常駐推薦伴手禮', '緊鄰中山北路林蔭大道，散步到寧夏夜市或條通美食街都很近'],
    watchoutPoints: ['建築與部分公設偏向典雅經典風格，非主打潮流打卡感', '泳池規模較小，主打商務休養與服務品質'],
    roomTips: '推薦預訂「尊爵客房」以上，翻新後木質溫潤設計搭配免治馬桶住起來最舒適。',
    keywords: ['台北老爺', '老爺大酒店', 'royal-nikko', 'royal nikko', 'ホテルロイヤルニッコー']
  },
  {
    id: 'hotel-gracery-taipei',
    name: '格拉斯麗台北飯店',
    enName: 'Hotel Gracery Taipei',
    tier: 'jp_chain',
    tierLabel: '🦖 日系獨立浴缸王',
    zoneId: 'stay-daan-dongmen',
    city: '台北市',
    region: 'north',
    address: '中正區忠孝東路二段 89 號',
    station: '捷運忠孝新生站 1 號出口步行 1 分',
    airportRoute: '日間：機捷 A1 轉板南線 2 站（約 50 分）｜松山機場 TSA 計程車 12 分',
    priceRangeTwd: 'NT$ 3,900–7,200／晚',
    ratingBenchmark: 'Agoda 9.0 ‧ Booking 9.0 ‧ Google 4.6★',
    countries: ['JP', 'HK', 'SEA', 'KR'],
    flags: ['🇯🇵', '🇭🇰', '🇸🇬', '🇰🇷'],
    whyForeignersLove: '日本藤田觀光 WHG 集團海外旗艦，忠孝新生站出口 1 分鐘即達、緊鄰華山 1914 文創園區，全房型配備日式獨立浴缸與洗浴分離衛浴，還有超人氣哥吉拉主題房！',
    praisePoints: ['「每一間房」都有真正獨立泡澡大浴缸與洗浴空間分離，走累一天泡湯超解壓', '步行 2 分鐘即達華山 1914 與阜杭豆漿（1 站距離），板南＋中和新蘆雙捷運交會', '限量哥吉拉與台式懷舊主題房吸引大批日本與香港親子／影迷專程入住'],
    watchoutPoints: ['哥吉拉主題房數量極少，往往需提前 2–3 個月搶訂', '標準房窗外部分面鄰棟建物，在意視野可選高樓層面忠孝東路房型'],
    roomTips: '即使住最基本雙人房也享日式獨立大浴缸，泡澡控必存口袋名單。',
    keywords: ['格拉斯麗', 'gracery taipei', 'グレイスリー台北', '그레이서리']
  },
  {
    id: 'hotel-kimpton-daan',
    name: '金普頓大安酒店',
    enName: 'Kimpton Da An Hotel',
    tier: 'boutique',
    tierLabel: '🍷 IHG 歐美潮旅指標',
    zoneId: 'stay-daan-dongmen',
    city: '台北市',
    region: 'north',
    address: '大安區仁愛路四段 27 巷 25 號',
    station: '捷運忠孝復興站 3 號出口步行 4 分',
    airportRoute: '日間：松山機場 TSA 文湖線僅 2 站（10 分）｜桃園 TPE 計程車約 45 分',
    priceRangeTwd: 'NT$ 6,500–12,000／晚',
    ratingBenchmark: 'Agoda 9.1 ‧ Booking 9.2 ‧ Google 4.6★',
    countries: ['US', 'EU', 'HK', 'JP'],
    flags: ['🇺🇸', '🇬🇧', '🇭🇰', '🇯🇵'],
    whyForeignersLove: '亞洲首間金普頓精品酒店，隱身靜謐東區仁愛路巷弄！如恩設計操刀摩登質感、每日傍晚免費 Social Hour 紅白酒暢飲＋頂樓 The Tavernist 餐廳，歐美點數玩家與設計控首選。',
    praisePoints: ['每日 17:30–18:30 免費 Social Hour 紅白酒與下酒小點，住客互動氛圍極佳', '隱身大安巷弄安靜高雅，步行 4 分到忠孝復興 SOGO 與東區精品咖啡圈', '免費借用設計感單車漫遊台北，對寵物與國際旅客極度友善'],
    watchoutPoints: ['無附設大型泳池，主打精品設計、餐酒與靜謐街區質感', '12 樓 The Tavernist 餐廳晚餐熱門，建議入住前先訂位'],
    roomTips: '推薦預訂「附陽台豪華房」，早晨可在大安綠意陽台喝手沖咖啡。',
    keywords: ['金普頓大安', '金普頓', 'kimpton da an', 'キンプトン大安', '킴튼 다안']
  },
  {
    id: 'hotel-w-taipei',
    name: '台北 W 飯店',
    enName: 'W Taipei',
    tier: 'luxury',
    tierLabel: '🍸 101 潮奢派對地標',
    zoneId: 'stay-xinyi',
    city: '台北市',
    region: 'north',
    address: '信義區忠孝東路五段 10 號',
    station: '捷運市政府站 2 號出口直達',
    airportRoute: '日間：機捷 A1 轉板南線直達（約 55 分）｜松山機場 TSA 計程車 15 分',
    priceRangeTwd: 'NT$ 9,500–19,000／晚',
    ratingBenchmark: 'Agoda 8.8 ‧ Booking 8.7 ‧ Google 4.4★',
    countries: ['US', 'HK', 'SEA', 'KR'],
    flags: ['🇺🇸', '🇭🇰', '🇸🇬', '🇰🇷'],
    whyForeignersLove: '信義計畫區夜生活與奢華潮流核心，全館 405 間客房已於 2025 年 1 月全面翻新完工，直通統一時代百貨，10 樓 WET 恆溫池畔酒吧與壯闊 101 景觀房是歐美與星馬潮客最愛。',
    praisePoints: ['捷運市政府站 2 號出口直達，下樓即微風信義、BELLAVITA 與新光三越百貨群', '全館客房已全面完成設計翻新，10 樓露天恆溫泳池＋WOOBAR 週末氣氛絕佳', '壯美 101 景觀房視野震撼，萬豪旅享家會員回訪率極高'],
    watchoutPoints: ['房價屬台北頂規區間，且週末 10 樓酒吧區較熱鬧', '跨年與國際大型展期房價攀升幅度大，建議提早鎖定早鳥方案'],
    roomTips: '預算允許必選「壯美 101 景觀房（Spectacular Room）」，夜晚在房內獨享 101 夜景。',
    keywords: ['w taipei', '台北w飯店', 'w 飯店', 'w酒店', 'w台北', 'w 타이베이']
  },
  {
    id: 'hotel-grand-hyatt',
    name: '台北君悅酒店',
    enName: 'Grand Hyatt Taipei',
    tier: 'luxury',
    tierLabel: '🎆 101 跨年與商展首排',
    zoneId: 'stay-xinyi',
    city: '台北市',
    region: 'north',
    address: '信義區松壽路 2 號',
    station: '捷運台北101/世貿站 5 號出口步行 3 分',
    airportRoute: '日間：機捷 A1 轉淡水信義線直達｜松山機場 TSA 計程車 15 分',
    priceRangeTwd: 'NT$ 7,200–15,000／晚',
    ratingBenchmark: 'Agoda 8.7 ‧ Booking 8.6 ‧ Google 4.4★',
    countries: ['US', 'SEA', 'JP', 'HK'],
    flags: ['🇺🇸', '🇮🇩', '🇲🇾', '🇯🇵'],
    whyForeignersLove: '緊貼台北 101 與世貿中心第一排的國際五星旗艦，取得台灣穆斯林友善餐旅認證並附多間高人氣中／西／日式餐廳，跨年煙火與國際展會首選。',
    praisePoints: ['走出大門過馬路即達台北 101 觀景台與鼎泰豐 101 店，地段無可取代', '具清真友善餐食服務，東南亞馬來西亞與印尼高端商旅入住比例極高', '戶外溫水泳池寬敞，凱菲屋自助餐與漂亮廣式海鮮餐廳評價穩定'],
    watchoutPoints: ['館體規模大，大型國際會議期間大廳辦理入住與早餐區較忙碌', '跨年 12/31 面 101 煙火房通常半年內即秒殺且價格高昂'],
    roomTips: '選訂「101 景觀房」或加購「嘉賓軒（Grand Club）」避開 1 樓早餐排隊人潮。',
    keywords: ['台北君悅', '君悅', 'grand hyatt taipei', 'グランドハイアット台北', '그랜드 하얏트 타이베이']
  },
  {
    id: 'hotel-citizenm-beimen',
    name: '台北北門世民酒店',
    enName: 'citizenM Taipei North Gate',
    tier: 'boutique',
    tierLabel: '🪟 荷蘭潮旅高空窗景',
    zoneId: 'stay-dadaocheng',
    city: '台北市',
    region: 'north',
    address: '中正區中華路一段 3 號',
    station: '捷運北門站 2 號出口步行 3 分 ‧ 機捷 A1 台北車站步行約 5–8 分',
    airportRoute: '日間：機捷 A1 直達車 35 分＋步行約 5–8 分即到｜深夜：國光 1819 北車下車步行 8 分',
    priceRangeTwd: 'NT$ 3,400–5,900／晚',
    ratingBenchmark: 'Agoda 8.8 ‧ Booking 8.8 ‧ Google 4.5★',
    countries: ['US', 'EU', 'HK', 'SEA'],
    flags: ['🇺🇸', '🇳🇱', '🇬🇧', '🇭🇰'],
    whyForeignersLove: '荷蘭前衛科技潮牌亞洲首店！鄰近捷運北門站 2 號出口、機捷 A1 與大稻埕／西門町交界，整片落地觀景窗＋全室 iPad 智慧調光＋24H 酒吧，歐美獨旅與數位遊牧最愛。',
    praisePoints: ['距捷運北門站 2 號出口僅 3 分鐘，步行 5–8 分直達機捷 A1 並串聯西門町與大稻埕', '超高 CP 值大片落地窗河景／北門古蹟夜景，King Size 靠窗大床拍照超美', '全房透過 iPad 控制窗簾、燈色與冷氣，2 樓客廳風格交誼區適合遠距工作'],
    watchoutPoints: ['品牌特色為「單一精巧房型（僅約 15 平方公尺）」，最多限住 2 位成人無法加床', '淋浴與洗手間採半透明霧面玻璃圓艙設計，較適合情侶或獨旅'],
    roomTips: '自助報到機可自選樓層與朝向，強烈推薦挑選「20 樓以上面淡水河夕陽景觀房」。',
    keywords: ['世民酒店', '北門世民', 'citizenm', 'シチズンm', '시티즌m', '시티즌엠']
  },
  {
    id: 'hotel-dg-dadaocheng',
    name: '大稻埕花園旅店',
    enName: 'D.G. Hotel Taipei',
    tier: 'boutique',
    tierLabel: '🏡 迪化街老宅花園',
    zoneId: 'stay-dadaocheng',
    city: '台北市',
    region: 'north',
    address: '大同區迪化街一段 334 號',
    station: '捷運大橋頭站 1 號出口步行 7 分',
    airportRoute: '日間：機捷 A1 轉計程車 8 分｜大稻埕碼頭步行 10 分',
    priceRangeTwd: 'NT$ 3,200–5,600／晚',
    ratingBenchmark: 'Agoda 8.8 ‧ Booking 8.9 ‧ Google 4.5★',
    countries: ['JP', 'US', 'EU', 'HK'],
    flags: ['🇯🇵', '🇺🇸', '🇫🇷', '🇭🇰'],
    whyForeignersLove: '藏身迪化街百年三進式閩南長屋中的南法鄉村花園旅店，1 樓就是透明玻璃屋早午餐咖啡廳，吸引無數日本與歐美文青專程入住體驗老台北慢生活。',
    praisePoints: ['真實入住迪化街百年歷史街屋，早晨下樓就能逛南北貨、中藥行與永樂市場', '玻璃天井中庭與南法彩繪瓷磚極具特色，附設精緻手作早午餐', '離延三夜市與寧夏夜市都很近，深入體驗最道地的老城風味'],
    watchoutPoints: ['距捷運站步行約 7–8 分鐘，夜間迪化街北段較安靜', '全館房間數稀少且具獨特格局，旺季須提前預訂'],
    roomTips: '喜歡陽光與天井氛圍者，建議預訂「花園雙人房」或陽台房型。',
    keywords: ['大稻埕花園旅店', 'd.g. hotel', 'dg hotel', '迪化街民宿']
  },
  {
    id: 'hotel-grand-view-beitou',
    name: '北投麗禧溫泉酒店',
    enName: 'Grand View Resort Beitou',
    tier: 'onsen',
    tierLabel: '♨️ 北投頂級白磺名宿',
    zoneId: 'stay-beitou',
    city: '台北市',
    region: 'north',
    address: '北投區幽雅路 30 號',
    station: '捷運北投站轉免費飯店專車 10 分直達',
    airportRoute: '桃園機場預約專車約 55 分｜北投站每日固定免費接駁車直達門口',
    priceRangeTwd: 'NT$ 13,500–22,000／晚',
    ratingBenchmark: 'Agoda 9.2 ‧ Booking 9.3 ‧ Google 4.6★',
    countries: ['HK', 'SEA', 'JP', 'US'],
    flags: ['🇭🇰', '🇸🇬', '🇯🇵', '🇺🇸'],
    whyForeignersLove: '北投區唯一的五星台式奢華溫泉度假飯店，坐擁大磺嘴第一口純淨白磺原湯、李祖原建築美學與米其林推薦雍翠庭，是港澳星馬與日本富豪客最愛泡湯殿堂。',
    praisePoints: ['每間客房皆附寬敞冷熱雙池觀音石原湯泡湯池與陽台山景', '露天大眾風呂採挑高石板與原木設計，泉質乳白滑順且私密感極高', '半自助式台式／西式早餐水準頂尖，北投捷運站免費定時接駁超貼心'],
    watchoutPoints: ['屬高單價頂級溫泉度假村，秋冬泡湯旺季週末常一房難求', '位處北投半山腰，晚餐建議直接於館內雍翠庭或歐陸餐廳享用'],
    roomTips: '不住宿也可預約「獨立湯屋」或「露天風呂＋下午茶」，入住則大推雅緻山景房。',
    keywords: ['北投麗禧', '麗禧酒店', '麗禧溫泉', '麗和大飯店', 'grand view resort beitou', 'グランドビューリゾート北投']
  },
  {
    id: 'hotel-kagaya-beitou',
    name: '日勝生加賀屋國際溫泉飯店',
    enName: 'Radium Kagaya International Hotel',
    tier: 'onsen',
    tierLabel: '♨️ 日本百選管家溫泉',
    zoneId: 'stay-beitou',
    city: '台北市',
    region: 'north',
    address: '北投區光明路 236 號',
    station: '捷運新北投站步行 5 分（緊鄰北投圖書館與溫泉博物館）',
    airportRoute: '日間：北捷紅線直達新北投站步行 5 分｜桃園機場專車約 55 分',
    priceRangeTwd: 'NT$ 11,500–19,500／晚',
    ratingBenchmark: 'Agoda 8.8 ‧ Booking 8.9 ‧ Google 4.4★',
    countries: ['HK', 'SEA', 'JP', 'KR'],
    flags: ['🇭🇰', '🇸🇬', '🇲🇾', '🇯🇵'],
    whyForeignersLove: '日本石川和倉溫泉名門加賀屋唯一海外直營館，純數寄屋建築工藝、和服管家奉茶款待與純正白磺溫泉，免搭接駁車即可漫步北投公園與地熱谷。',
    praisePoints: ['地點就在北投公園正對面，步行即可參觀綠建築圖書館、溫泉博物館與地熱谷', '全館日式榻榻米和室與會席料理充滿儀式感，香港與星馬親子孝親最愛', '貼心提供花色浴衣租借體驗與專業管家迎賓奉茶'],
    watchoutPoints: ['日式傳統建築隔音略遜現代鋼構飯店，館內走廊建議輕聲慢步', '一泊二食價格偏高，建議透過易遊網或 Agoda 搭配淡季專案'],
    roomTips: '帶長輩或小孩推薦選「園景和洋標準套房」，既有床架又有榻榻米泡茶區。',
    keywords: ['加賀屋', 'radium kagaya', 'kagaya taipei', '加賀屋北投']
  },
  {
    id: 'hotel-jiufen-something-easy',
    name: '九份山城逸境',
    enName: 'Something Easy Inn Jiufen',
    tier: 'boutique',
    tierLabel: '🏮 九份絕美海景過夜王',
    zoneId: 'stay-jiufen',
    city: '新北市',
    region: 'north',
    address: '瑞芳區基山街 195 號',
    station: '台鐵瑞芳站轉公車 788/965 或計程車 15 分',
    airportRoute: '台北西門／北門搭 965 快速公車直達九份老街（約 65 分）',
    priceRangeTwd: 'NT$ 3,600–6,500／晚',
    ratingBenchmark: 'Agoda 9.4 ‧ Booking 9.5 ‧ Google 4.9★',
    countries: ['JP', 'KR', 'US', 'HK'],
    flags: ['🇯🇵', '🇰🇷', '🇺🇸', '🇭🇰'],
    whyForeignersLove: '九份老街評分最高的頂級景觀民宿！獨享頂樓絕美基隆嶼海景露台、24H 免費膠囊咖啡與手工餅乾，讓外國旅人在夜間遊客散去後獨享靜謐紅燈籠山城。',
    praisePoints: ['房內大片海景窗與頂樓觀景露台可一次收盡九份夕陽、漁火與清晨雲海', '入住即可避開白天觀光團人潮，享受清晨 07:00 無人的豎崎路紅燈籠階梯', '24H 免費迷你吧咖啡點心與細緻管家服務，Google 評價近滿分 4.9★'],
    watchoutPoints: ['部分特定景觀房型（如沐暮／逸隱／沐月等）不接待 12 歲（含）以下孩童，訂房前請確認房型年齡限制；全館無電梯且位於老街階梯上段', '房數極少，建議提早 1–2 個月預訂，攜帶大行李建議先寄放台北車站／瑞芳站'],
    roomTips: '首選「漫步／沐光海景陽台雙人房」，輕裝帶過夜小包上山最愜意。',
    keywords: ['山城逸境', 'something easy inn', '九份民宿', '九份住宿']
  },
  {
    id: 'hotel-cozzi-blu-taoyuan',
    name: '和逸飯店・桃園館',
    enName: 'COZZI Blu Taoyuan',
    tier: 'value_biz',
    tierLabel: '🦈 機捷 A18 紅眼親子首選',
    zoneId: 'stay-taoyuan-qingpu',
    city: '桃園市',
    region: 'north',
    address: '中壢區春德路 101 號',
    station: '高鐵桃園站／機捷 A18 步行 8 分（連通華泰名品城＆Xpark）',
    airportRoute: '日間：機捷 A12/A13 僅 17 分直達 A18｜深夜：桃園機場計程車 15 分鐘即達',
    priceRangeTwd: 'NT$ 4,500–8,500／晚',
    ratingBenchmark: 'Agoda 8.9 ‧ Booking 8.8 ‧ Google 4.4★',
    countries: ['HK', 'SEA', 'JP', 'US'],
    flags: ['🇭🇰', '🇸🇬', '🇲🇾', '🇯🇵'],
    whyForeignersLove: '搭早班機或紅眼落地旅客的第一選擇！海洋主題設計連通日本橫濱八景島 Xpark 水族館、新光影城與華泰名品城 Outlet，回國前最後一晚瘋狂掃貨超順路。',
    praisePoints: ['距桃園機場僅 15 分車程，紅眼班機落地免奔波進台北就能立刻舒眠', '日間空橋直通 Xpark 水族館與露天華泰名品城 Outlet，親子與購物族零耗時', '房間寬敞新穎、附獨立浴缸，還有船艙風格逸・市集自助餐與夜宿水族館企劃'],
    watchoutPoints: ['離台北市區需搭高鐵 19 分或機捷 50 分；連通空橋有開放時段（平日 11:00–21:00／假日 11:00–22:00），紅眼深夜須改走地面道路', '假日自助早餐人潮多，建議錯峰用餐'],
    roomTips: '安排「回國前一晚入住」：白天逛華泰名品城＋Xpark，隔天早上 15 分鐘直奔桃園機場！',
    keywords: ['和逸飯店桃園', '和逸桃園', 'cozzi blu', 'コッツィブルー', '코지 블루']
  },
  {
    id: 'hotel-beacon-taichung',
    name: '碧根逢甲酒店（原逢甲碧根行館）',
    enName: 'Beacon Hotel Taichung',
    tier: 'value_biz',
    tierLabel: '🍢 逢甲夜市正門口',
    zoneId: 'stay-taichung-fengjia',
    city: '台中市',
    region: 'central',
    address: '西屯區福星路 427 號',
    station: '高鐵台中站轉公車 160 路直達逢甲大學站步行 2 分',
    airportRoute: '台中清泉崗機場 RMQ 計程車 25 分｜高鐵台中站計程車 20 分',
    priceRangeTwd: 'NT$ 2,300–4,500／晚',
    ratingBenchmark: 'Agoda 8.6 ‧ Booking 8.5 ‧ Google 4.3★',
    countries: ['HK', 'SEA', 'KR'],
    flags: ['🇭🇰', '🇸🇬', '🇲🇾', '🇰🇷'],
    whyForeignersLove: '香港與星馬旅客玩台中逢甲的指標商旅——下樓過個馬路就是逢甲夜市正核心，逛累直接把宵夜買回房吹冷氣享用，房價親民又乾淨。',
    praisePoints: ['座落逢甲夜市第一排黃金地段，下樓 30 秒開吃明倫蛋餅與官芝霖大腸包小腸', '免費提供自助咖啡點心與貼心行李寄放，對星馬港自由行極友善', '房內空間方正明亮，CP 值遠勝同級市區商旅'],
    watchoutPoints: ['週末夜晚樓下逢甲商圈熱鬧非凡，淺眠者建議備註高樓層非臨路房', '離台中火車站約 20 分車程，前往日月潭建議搭高鐵站台灣好行'],
    roomTips: '預訂時備註「10 樓以上安靜房型」，既享夜市零距離又一夜好眠。',
    keywords: ['碧根逢甲', '碧根行館', 'beacon hotel taichung', '逢甲住宿']
  },
  {
    id: 'hotel-uij-tainan',
    name: '友愛街旅館',
    enName: 'U.I.J Hotel & Hostel',
    tier: 'boutique',
    tierLabel: '📀 台南設計旅宿天花板',
    zoneId: 'stay-tainan-westcentral',
    city: '台南市',
    region: 'south',
    address: '中西區友愛街 115 巷 5 號',
    station: '台鐵台南站計程車 8 分 ‧ 步行 3 分即達國華街與美術館二館',
    airportRoute: '高鐵台南站轉免費高鐵快捷 H31 至建興國中（孔廟）站步行約 8–9 分',
    priceRangeTwd: 'NT$ 1,200（青旅）–5,800（設計房）／晚',
    ratingBenchmark: 'Agoda 9.3 ‧ Booking 9.4 ‧ Google 4.7★',
    countries: ['JP', 'US', 'HK', 'EU'],
    flags: ['🇯🇵', '🇺🇸', '🇭🇰', '🇪🇺'],
    whyForeignersLove: '日本雜誌《BRUTUS》與歐美設計媒體爭相報導的台南必住潮旅！結合 24H 粅粅書房、指定房型黑膠唱盤、工業風露台廚房與質感沐浴備品，走 3 分鐘就是國華街美食天堂。',
    praisePoints: ['友樂／友愛等高階房型配備黑膠唱盤與精選唱片，館內並選用 Aesop／(MALIN+GOETZ) 等質感備品', '3 樓大共享廚房與露天陽台氣氛超棒，同時提供背包客床位與獨立客房', '下樓步行 3 分即達台南美術館二館、林百貨、友愛街牛肉湯與國華街小吃'],
    watchoutPoints: ['基本「友緻客房」與青旅床位未配置房內黑膠唱盤，黑膠控請指定友樂／友愛房型；週末常提早售罄', '部分經典房型不含早餐，但台南正門外就是滿滿牛肉湯與鹹粥早餐戰區'],
    roomTips: '入住友樂／友愛房型別忘了去 1 樓 24H 書房挑選黑膠回房播放，並預留清晨去喝牛肉湯！',
    keywords: ['友愛街旅館', '友愛街', 'u.i.j', 'uij hotel', '友愛街ホテル']
  },
  {
    id: 'hotel-intercontinental-kaohsiung',
    name: '高雄洲際酒店',
    enName: 'InterContinental Kaohsiung',
    tier: 'luxury',
    tierLabel: '🌊 亞灣區國際奢華新星',
    zoneId: 'stay-kaohsiung-pier2',
    city: '高雄市',
    region: 'south',
    address: '前鎮區新光路 33 號',
    station: '高捷紅線三多商圈站步行 5 分 ‧ 輕軌高雄展覽館站步行 6 分',
    airportRoute: '高雄小港國際機場 KHH 搭高捷紅線直達僅 15 分鐘（免換車！）',
    priceRangeTwd: 'NT$ 6,500–12,500／晚',
    ratingBenchmark: 'Agoda 9.2 ‧ Booking 9.2 ‧ Google 4.6★',
    countries: ['HK', 'SEA', 'JP', 'US'],
    flags: ['🇭🇰', '🇸🇬', '🇯🇵', '🇺🇸'],
    whyForeignersLove: 'IHG 集團在南台灣的奢華地標，距離高雄小港機場搭紅線捷運僅 5 站免換車（約 15 分鐘）！客房配備小美犀智慧語音、Byredo 備品與高雄港灣高空景觀，演唱會與星馬港澳客首選。',
    praisePoints: ['小港機場 KHH 紅線 5 站（R4→R8）免換車直達三多商圈，國際班機進出高雄最省時', '全室 Byredo 頂級備品、Dyson 吹風機與智慧語音管家，硬體規格全台前段班', '步行搭輕軌 10 分直達駁二藝術特區與大港橋，館內湛露中餐廳與 SEEDS 早餐大獲好評'],
    watchoutPoints: ['高雄世運主場館舉辦國際巨星演唱會週末一房難求且房價倍增', '港景視野集中於高樓層，建議預訂豪華港景房'],
    roomTips: '從香港／日本／新加坡直飛小港機場（KHH）時入住此館，下機 30 分內就能開泡港景浴缸！',
    keywords: ['高雄洲際', 'intercontinental kaohsiung', 'インターコンチネンタル高雄']
  }
];

function buildHotelOtaLinks(h) {
  const cleanName = String(h.name || '').replace(/（.*?）/g, '').trim();
  const qZh = `${cleanName} ${h.city}`;
  const qEn = `${h.enName} ${h.city === '台北市' ? 'Taipei' : h.city}`;
  return {
    agoda: `https://www.google.com/search?q=${encodeURIComponent('site:agoda.com/zh-tw ' + (h.enName || cleanName))}`,
    eztravel: `https://www.google.com/search?q=${encodeURIComponent('site:hotel.eztravel.com.tw ' + cleanName)}`,
    booking: `https://www.booking.com/searchresults.zh-tw.html?ss=${encodeURIComponent(qEn)}`,
    trip: `https://tw.trip.com/hotels/list?keyword=${encodeURIComponent(qZh)}`,
    rakuten: `https://www.google.com/search?q=${encodeURIComponent('site:travel.rakuten.co.jp ' + cleanName)}`,
    googleMaps: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(qZh)}`
  };
}

function buildHotelShowcase(posts = []) {
  const safePosts = Array.isArray(posts) ? posts : [];
  return FOREIGNER_HOTEL_SHOWCASE.map((h) => {
    const matchedPostIds = [];
    const seenAuthors = new Set();
    for (const p of safePosts) {
      const hay = `${p.title || ''} ${p.matchText || p.text || ''} ${p.translatedText || ''}`.toLowerCase();
      const hit = (h.keywords || []).some((kw) => kw && hay.includes(String(kw).toLowerCase()));
      if (hit) {
        const aKey = String(p.author?.id || p.author?.handle || p.id || '').toLowerCase();
        if (aKey && seenAuthors.has(aKey)) continue;
        if (aKey) seenAuthors.add(aKey);
        if (p.id) matchedPostIds.push(p.id);
      }
    }
    return {
      ...h,
      otaLinks: buildHotelOtaLinks(h),
      liveMentions: matchedPostIds.length,
      matchedPostIds: matchedPostIds.slice(0, 6)
    };
  });
}

function buildOtaReviewPulse(posts = [], hotelShowcase = []) {
  const safePosts = Array.isArray(posts) ? posts : [];
  const stayPosts = safePosts.filter((p) => p.category === 'stay' || p.otaPlatform || p.forumCountry === 'OTA_STAY');
  const countMatch = (re) => stayPosts.filter((p) => re.test(`${p.otaPlatform || ''} ${p.sourceLabel || ''} ${p.forumSite || ''} ${p.title || ''} ${p.text || ''}`)).length;

  const platforms = [
    {
      id: 'agoda',
      name: 'Agoda 台灣住宿實評',
      icon: '🛎️',
      strength: '日／韓／東南亞自由行住客評價最海量，即時降價與無窗房提醒最透明',
      liveCount: countMatch(/agoda|아고다/i),
      url: 'https://www.agoda.com/zh-tw/city/taipei-tw.html',
      searchPrefix: 'https://www.google.com/search?q=site:agoda.com/zh-tw+'
    },
    {
      id: 'eztravel',
      name: '易遊網 ezTravel 台灣旅宿',
      icon: '✈️',
      strength: '台灣年度「最美飯店」票選、高鐵聯票加購與在地星級飯店早鳥專案最齊全',
      liveCount: countMatch(/易遊網|eztravel/i),
      url: 'https://hotel.eztravel.com.tw/',
      searchPrefix: 'https://www.google.com/search?q=site:hotel.eztravel.com.tw+'
    },
    {
      id: 'booking',
      name: 'Booking.com 國際住客評分',
      icon: '🛏️',
      strength: '歐美、澳紐與香港獨旅實住長篇評價最多，清潔度／地點／Wi-Fi 分項評分精準',
      liveCount: countMatch(/booking\.com|國際訂房評測/i),
      url: 'https://www.booking.com/country/tw.zh-tw.html',
      searchPrefix: 'https://www.booking.com/searchresults.zh-tw.html?ss='
    },
    {
      id: 'trip',
      name: 'Trip.com 台灣熱門飯店榜',
      icon: '🧳',
      strength: '港澳、韓國與新加坡旅客口碑榜單更新快，內建真實住客房型實拍與退改彈性',
      liveCount: countMatch(/trip\.com|港客宿評|runhotel/i),
      url: 'https://tw.trip.com/hotels/list?city=617',
      searchPrefix: 'https://tw.trip.com/hotels/list?keyword='
    },
    {
      id: 'rakuten',
      name: '樂天旅遊／note.com 日客宿評',
      icon: '🏮',
      strength: '日本旅客對免治馬桶、浴缸、日語櫃檯、插座與早餐水準的極致挑剔實測報告',
      liveCount: countMatch(/楽天|樂天|note\.com.*ホテル|台北飯店實住/i),
      url: 'https://travel.rakuten.co.jp/kaigai/area/taiwan/',
      searchPrefix: 'https://www.google.com/search?q=site:travel.rakuten.co.jp+'
    },
    {
      id: 'google',
      name: 'Google 地圖最新實拍評論',
      icon: '🗺️',
      strength: '依「最新排序」可即時揪出近期整修噪音、冷氣異味或剛翻新完成的真實房況',
      liveCount: stayPosts.length,
      url: 'https://www.google.com/maps/search/?api=1&query=Taipei+best+hotels',
      searchPrefix: 'https://www.google.com/maps/search/?api=1&query='
    }
  ];

  const recentReviews = stayPosts
    .slice()
    .sort((a, b) => (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0))
    .slice(0, 12)
    .map((p) => ({
      id: p.id,
      title: p.title || (p.text || '').slice(0, 80),
      translatedText: p.translatedText || '',
      platform: p.otaPlatform || p.sourceLabel || p.forumSite || '住宿實評',
      flag: p.langFlag || '🏨',
      createdAt: p.createdAt,
      url: p.url
    }));

  return {
    totalStayPosts: stayPosts.length,
    totalShowcaseHotels: hotelShowcase.length,
    platforms,
    recentReviews,
    honestNote: 'Agoda、易遊網、Booking.com 等商業訂房網站採動態登入與反爬蟲防護，本頁透過合法公開 RSS／新聞索引即時聚合最新住宿評測與榜單，並於每間飯店提供六大訂房網一鍵直連，點擊即可直看即時房價與最新住客評論。'
  };
}

// ============================================================================
// 六、主整合函式 (buildForeignPulseIntel) 與 HTTP Handler (handleIntelApi)
// ============================================================================

async function warmIntelUpstreams(opts = {}) {
  // 平行預熱不依賴 posts 的外部即時端點（具 TTL 快取，不會重複打上游）
  await Promise.allSettled([
    fetchTaipeiWeather(opts),
    fetchLiveTaiwanFlights(opts),
    fetchSearchDemand(opts),
    fetchLiveTwdFx(opts),
    fetchExpatBriefings(opts),
    fetchExpatLifePulse(opts)
  ]);
}

async function buildForeignPulseIntel(options = {}) {
  const {
    posts = [],
    spots = [],
    translateTexts = intelConfig.translateTexts,
    isDisallowedRedirectHost = intelConfig.isDisallowedRedirectHost,
    setBoundedMap = intelConfig.setBoundedMap,
    force = false
  } = options;

  if (typeof setBoundedMap === 'function') {
    intelConfig.setBoundedMap = setBoundedMap;
  }

  const nowMs = Date.now();
  const { taiwanTime, taiwanHour, activeSlot } = getTaiwanClock(nowMs);

  const fetchOpts = { force, translateTexts, isDisallowedRedirectHost };
  const [weatherRes, flightsRes, searchRes, fxRes, expatRes, lifeRes] = await Promise.allSettled([
    fetchTaipeiWeather(fetchOpts),
    fetchLiveTaiwanFlights(fetchOpts),
    fetchSearchDemand(fetchOpts),
    fetchLiveTwdFx(fetchOpts),
    fetchExpatBriefings(fetchOpts),
    fetchExpatLifePulse(fetchOpts)
  ]);

  const taipeiWeather =
    weatherRes.status === 'fulfilled'
      ? weatherRes.value
      : {
          ok: false,
          tempC: null,
          rainProb: null,
          weatherCode: null,
          conditionLabel: '氣象暫無法取得',
          isRainy: false,
          indoorShiftHint: '即時氣象暫時無法連線'
        };

  const flights =
    flightsRes.status === 'fulfilled'
      ? flightsRes.value
      : {
          ok: false,
          source: 'FlightRadar24 全台 4 大國際機場即時雷達 (TPE 桃園 / TSA 松山 / KHH 小港 / RMQ 台中)',
          inboundCount: 0,
          outboundCount: 0,
          byCountry: [],
          inboundList: [],
          outboundList: [],
          airportTransitSurge: buildAirportTransitSurge([], [])
        };

  const searchDemand =
    searchRes.status === 'fulfilled'
      ? searchRes.value
      : {
          ok: false,
          googleSuggest: [],
          wikiTrends: [],
          upcomingHolidays: [],
          basis: '真實抓取 Google 8 國即時搜尋建議、8 語維基近 7 日閱讀量與 Nager.Date 12 國連假預警'
        };

  const northernHub = buildNorthernHub(flights, taipeiWeather, posts, spots, activeSlot, nowMs);
  const stayZones = enrichStayZones(posts, spots);
  const hotelShowcase = buildHotelShowcase(posts);
  const otaReviewPulse = buildOtaReviewPulse(posts, hotelShowcase);
  const foodHotspots = enrichFoodHotspots(posts, spots);
  const favoriteShops = buildForeignerFavoriteShops(posts);
  const nowAndNext = buildNowAndNext({
    taiwanHour,
    activeSlot,
    weather: taipeiWeather,
    flights,
    searchDemand,
    posts,
    spots,
    northernHub,
    nowMs
  });

  const liveFx = fxRes.status === 'fulfilled' ? fxRes.value : { ok: false, items: [] };
  const expatBriefings = expatRes.status === 'fulfilled' ? expatRes.value : { ok: false, items: [] };
  const expatLifePulse = lifeRes.status === 'fulfilled' ? lifeRes.value : { ok: false, items: [] };
  const deepTaiwan = buildDeepTaiwanIntel({
    taipeiWeather,
    liveFx,
    expatBriefings,
    expatLifePulse,
    posts,
    nowMs
  });

  return {
    generatedAt: new Date(nowMs).toISOString(),
    taiwanTime,
    taiwanHour,
    activeSlot,
    taipeiWeather,
    flights,
    searchDemand,
    nowAndNext,
    northernHub,
    stayZones,
    hotelShowcase,
    otaReviewPulse,
    foodHotspots,
    favoriteShops,
    deepTaiwan
  };
}

function loadFallbackPostsAndSpotsFromDisk() {
  try {
    if (!fs.existsSync(intelConfig.snapshotFilePath)) return { posts: [], spots: [] };
    const raw = JSON.parse(fs.readFileSync(intelConfig.snapshotFilePath, 'utf8'));
    return {
      posts: Array.isArray(raw?.posts) ? raw.posts : [],
      spots: Array.isArray(raw?.spots) ? raw.spots : []
    };
  } catch (_) {
    return { posts: [], spots: [] };
  }
}

const intelApiCacheState = {
  payloadStr: '',
  expireAt: 0,
  lastForceMs: 0,
  inFlight: null
};

function loadFallbackIntelFromDisk() {
  try {
    const filePath = intelConfig.snapshotFilePath;
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return raw && raw.intel && typeof raw.intel === 'object' ? raw.intel : null;
  } catch (_) {
    return null;
  }
}

async function handleIntelApi(req, res, parsedUrl) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    if (!res.headersSent && !res.writableEnded) {
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: '僅支援 GET / HEAD 請求' }));
    }
    return;
  }

  const headOnly = req.method === 'HEAD';
  const now = Date.now();
  const wantForce = Boolean(parsedUrl && parsedUrl.searchParams && parsedUrl.searchParams.get('refresh') === '1');
  const allowForce = wantForce && (now - intelApiCacheState.lastForceMs >= 60000);

  if (!allowForce && intelApiCacheState.payloadStr && now < intelApiCacheState.expireAt) {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=120'
    });
    res.end(headOnly ? '' : intelApiCacheState.payloadStr);
    return;
  }

  try {
    if (allowForce) intelApiCacheState.lastForceMs = now;
    if (!intelApiCacheState.inFlight) {
      intelApiCacheState.inFlight = (async () => {
        let ctx = { posts: [], spots: [] };
        if (typeof intelConfig.getFeedContext === 'function') {
          try {
            const fetched = await intelConfig.getFeedContext();
            if (fetched && typeof fetched === 'object') {
              ctx = {
                posts: Array.isArray(fetched.posts) ? fetched.posts : [],
                spots: Array.isArray(fetched.spots) ? fetched.spots : []
              };
            }
          } catch (_) {
            ctx = loadFallbackPostsAndSpotsFromDisk();
          }
        } else {
          ctx = loadFallbackPostsAndSpotsFromDisk();
        }

        const intel = await buildForeignPulseIntel({
          posts: ctx.posts,
          spots: ctx.spots,
          translateTexts: intelConfig.translateTexts,
          isDisallowedRedirectHost: intelConfig.isDisallowedRedirectHost,
          setBoundedMap: intelConfig.setBoundedMap,
          force: allowForce
        });

        const body = JSON.stringify({ success: true, intel });
        intelApiCacheState.payloadStr = body;
        intelApiCacheState.expireAt = Date.now() + 90000;
        return body;
      })().finally(() => {
        intelApiCacheState.inFlight = null;
      });
    }

    const body = await intelApiCacheState.inFlight;
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': allowForce ? 'no-store' : 'public, max-age=120'
    });
    res.end(headOnly ? '' : body);
  } catch (err) {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    if (intelApiCacheState.payloadStr) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(headOnly ? '' : intelApiCacheState.payloadStr);
      return;
    }
    const diskIntel = loadFallbackIntelFromDisk();
    if (diskIntel) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(headOnly ? '' : JSON.stringify({ success: true, stale: true, fallbackDisk: true, intel: diskIntel }));
      return;
    }
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(headOnly ? '' : JSON.stringify({
      success: false,
      error: '無法載入台灣旅遊即時情報與北部交通分析',
      detail: err ? err.message : ''
    }));
  }
}

module.exports = {
  configure,
  buildForeignPulseIntel,
  warmIntelUpstreams,
  handleIntelApi,
  fetchLiveTaiwanFlights,
  fetchTaipeiWeather,
  fetchSearchDemand,
  NORTH_STATIONS,
  NORTH_MOBILITY_ROUTES,
  STAY_ZONES,
  FOOD_HOTSPOTS,
  COUNTRY_META,
  TIME_SLOTS,
  AIRPORT_DICT,
  AIRLINE_DICT
};
