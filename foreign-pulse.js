/* ============================================================================
 * 台灣在地外國人動態 × 即時台灣旅遊景點資訊瀏覽器 (window.ForeignPulseApp)
 * ----------------------------------------------------------------------------
 * 三端原生相容：本機 Node 代理伺服器 / Android WebView (OkHttp) / GitHub Pages 純靜態
 * 安全原則：所有外部字串強制 escapeHtml，所有外部 URL 強制 http(s) 白名單檢查
 * 語言規範：100% 繁體中文（台灣），內建台灣用語正規化詞典
 * ============================================================================ */
(function (global) {
  'use strict';

  /* --------------------------------------------------------------------------
   * 一、環境偵測與常數設定
   * -------------------------------------------------------------------------- */
  const isAndroidApp = Boolean(
    global.AndroidBridge != null ||
    (global.location && (
      global.location.protocol === 'file:' ||
      global.location.hostname === 'appassets.androidplatform.net'
    ))
  );

  const isLocalNode = Boolean(
    !isAndroidApp &&
    global.location &&
    !String(global.location.hostname || '').endsWith('.github.io') &&
    (global.location.hostname === 'localhost' || global.location.hostname === '127.0.0.1')
  );

  const RAW_SNAPSHOT_URL = 'https://raw.githubusercontent.com/JaneDe0214/taiwan-neighborhood-monitor/main/data/foreign-pulse.json';
  const PAGES_SNAPSHOT_URL = 'https://janede0214.github.io/taiwan-neighborhood-monitor/data/foreign-pulse.json';
  const LOCAL_SNAPSHOT_URL = './data/foreign-pulse.json';

  const STORAGE_KEYS = {
    translateCache: 'fp_translate_cache_v1',
    byok: 'fp_byok_keys_v1',
    displayMode: 'fp_display_mode_v1'
  };

  const MAX_TRANSLATE_CACHE = 300;
  const PAGE_SIZE = 18;
  const AUTO_REFRESH_MS = 5 * 60 * 1000;

  // 內嵌無破圖佔位圖 (乾淨深藍漸層 SVG Data URI，僅作為靜態系統常數使用)
  const PLACEHOLDER_SVG = 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400">' +
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
    '<stop offset="0%" stop-color="#0f172a"/><stop offset="100%" stop-color="#1e293b"/>' +
    '</linearGradient></defs><rect width="640" height="400" fill="url(#g)"/>' +
    '<text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="#64748b" font-family="sans-serif" font-size="22">圖片暫時無法載入</text></svg>'
  );

  /* --------------------------------------------------------------------------
   * 二、資安跳脫、URL 驗證與共用工具函式
   * -------------------------------------------------------------------------- */
  function escapeHtml(val) {
    if (val === null || val === undefined) return '';
    return String(val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeHttpUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    try {
      const u = new URL(trimmed, global.location ? global.location.href : 'https://example.com');
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        return u.href;
      }
    } catch (_) {}
    return '';
  }

  function stripHtmlToText(raw) {
    if (!raw) return '';
    const s = String(raw)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]*>/g, ' ');
    let decoded = '';
    try {
      const ta = document.createElement('textarea');
      ta.innerHTML = s;
      decoded = typeof ta.value === 'string' && ta.value.length > 0 ? ta.value : '';
    } catch (_) {}
    if (!decoded) {
      decoded = s
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, ' ');
    }
    return decoded.replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
  }

  function resolveImageUrl(rawUrl, preferProxy) {
    const safe = sanitizeHttpUrl(rawUrl);
    if (!safe) return '';
    if (isLocalNode && preferProxy) {
      return '/api/foreign-pulse/image?url=' + encodeURIComponent(safe);
    }
    return safe;
  }

  function showToastMsg(msg, type) {
    if (typeof global.showToast === 'function') {
      try { global.showToast(msg, type || 'info'); return; } catch (_) {}
    }
    console.info('[ForeignPulse]', msg);
  }

  function triggerHapticFeedback() {
    if (typeof global.triggerHaptic === 'function') {
      try { global.triggerHaptic(); } catch (_) {}
    }
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    const toRad = (d) => (d * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  async function fetchWithTimeout(url, options, timeoutMs) {
    const ms = timeoutMs || 12000;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), ms) : null;
    try {
      const opts = Object.assign({}, options || {});
      if (controller && !opts.signal) opts.signal = controller.signal;
      return await fetch(url, opts);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function formatRelativeTime(tsMs) {
    if (!tsMs || !Number.isFinite(tsMs)) return '近期';
    const diffSec = Math.floor((Date.now() - tsMs) / 1000);
    if (diffSec < 60) return '剛剛';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分鐘前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小時前`;
    if (diffSec < 86400 * 30) return `${Math.floor(diffSec / 86400)} 天前`;
    return formatTaiwanDateTime(tsMs, true);
  }

  function formatTaiwanDateTime(tsMs, dateOnly) {
    if (!tsMs || !Number.isFinite(tsMs)) return '--';
    try {
      const fmt = new Intl.DateTimeFormat('zh-TW', dateOnly ? {
        timeZone: 'Asia/Taipei',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      } : {
        timeZone: 'Asia/Taipei',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      });
      return fmt.format(new Date(tsMs));
    } catch (_) {
      const d = new Date(tsMs);
      return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
  }

  /* --------------------------------------------------------------------------
   * 三、SLERP 球面大圓弧線演算法 (24 段球面插值 + 國際換日線 ±180° 精準拆線)
   * -------------------------------------------------------------------------- */
  function computeGreatCircleSegments(p1, p2, steps) {
    const segCount = Math.max(8, steps || 24);
    const lat1 = (p1[0] * Math.PI) / 180;
    const lon1 = (p1[1] * Math.PI) / 180;
    const lat2 = (p2[0] * Math.PI) / 180;
    const lon2 = (p2[1] * Math.PI) / 180;

    const v1 = [Math.cos(lat1) * Math.cos(lon1), Math.cos(lat1) * Math.sin(lon1), Math.sin(lat1)];
    const v2 = [Math.cos(lat2) * Math.cos(lon2), Math.cos(lat2) * Math.sin(lon2), Math.sin(lat2)];
    const dot = Math.max(-1, Math.min(1, v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2]));
    const omega = Math.acos(dot);

    const rawPts = [];
    if (omega < 1e-5) {
      rawPts.push([p1[0], p1[1]], [p2[0], p2[1]]);
    } else {
      const sinOmega = Math.sin(omega);
      for (let i = 0; i <= segCount; i++) {
        const t = i / segCount;
        const a = Math.sin((1 - t) * omega) / sinOmega;
        const b = Math.sin(t * omega) / sinOmega;
        const x = a * v1[0] + b * v2[0];
        const y = a * v1[1] + b * v2[1];
        const z = a * v1[2] + b * v2[2];
        const lat = (Math.atan2(z, Math.sqrt(x * x + y * y)) * 180) / Math.PI;
        const lon = (Math.atan2(y, x) * 180) / Math.PI;
        rawPts.push([lat, lon]);
      }
    }

    // 跨越國際換日線 (±180°) 自動精準拆線，杜絕橫跨全圖的錯誤直線
    const segments = [];
    let current = [rawPts[0]];
    for (let i = 1; i < rawPts.length; i++) {
      const prev = rawPts[i - 1];
      const curr = rawPts[i];
      const diff = curr[1] - prev[1];
      if (Math.abs(diff) > 180) {
        const sign = prev[1] >= 0 ? 1 : -1;
        const edgeA = sign * 180;
        const edgeB = -sign * 180;
        const adjustedCurrLon = curr[1] + sign * 360;
        const denom = adjustedCurrLon - prev[1];
        const ratio = Math.abs(denom) > 1e-6 ? (edgeA - prev[1]) / denom : 0.5;
        const crossLat = prev[0] + (curr[0] - prev[0]) * Math.max(0, Math.min(1, ratio));
        current.push([crossLat, edgeA]);
        segments.push(current);
        current = [[crossLat, edgeB], curr];
      } else {
        current.push(curr);
      }
    }
    if (current.length > 0) segments.push(current);
    return segments;
  }

  // 台灣本島短距離優雅二次貝茲弧線 (用於台灣跨縣市人潮移動走廊)
  function computeCurvedArc(p1, p2, curvature) {
    const k = curvature === undefined ? 0.18 : curvature;
    const midLat = (p1[0] + p2[0]) / 2;
    const midLon = (p1[1] + p2[1]) / 2;
    const dLat = p2[0] - p1[0];
    const dLon = p2[1] - p1[1];
    const ctrlLat = midLat - dLon * k;
    const ctrlLon = midLon + dLat * k;
    const pts = [];
    const N = 20;
    for (let i = 0; i <= N; i++) {
      const t = i / N;
      const u = 1 - t;
      pts.push([
        u * u * p1[0] + 2 * u * t * ctrlLat + t * t * p2[0],
        u * u * p1[1] + 2 * u * t * ctrlLon + t * t * p2[1]
      ]);
    }
    return pts;
  }

  /* --------------------------------------------------------------------------
   * 四、語系設定、台灣用語正規化與官方入境基準
   * -------------------------------------------------------------------------- */
  const REGION_META = {
    all:     { id: 'all',     label: '全台灣' },
    north:   { id: 'north',   label: '北部' },
    central: { id: 'central', label: '中部' },
    south:   { id: 'south',   label: '南部' },
    east:    { id: 'east',    label: '東部' },
    islands: { id: 'islands', label: '離島' }
  };

  const LANG_META = {
    ja: { code: 'ja', group: 'ja', flag: '🇯🇵', label: '日語',   name: '日本旅人' },
    ko: { code: 'ko', group: 'ko', flag: '🇰🇷', label: '韓語',   name: '韓國旅人' },
    en: { code: 'en', group: 'en', flag: '🇺🇸', label: '英語',   name: '歐美英語圈' },
    th: { code: 'th', group: 'th', flag: '🇹🇭', label: '泰語',   name: '泰國旅人' },
    vi: { code: 'vi', group: 'vi', flag: '🇻🇳', label: '越語',   name: '越南旅人' },
    id: { code: 'id', group: 'id', flag: '🇮🇩', label: '印尼語', name: '印尼旅人' },
    fr: { code: 'fr', group: 'eu', flag: '🇫🇷', label: '法語',   name: '歐洲語系' },
    de: { code: 'de', group: 'eu', flag: '🇩🇪', label: '德語',   name: '歐洲語系' },
    es: { code: 'es', group: 'eu', flag: '🇪🇸', label: '西語',   name: '歐洲語系' },
    it: { code: 'it', group: 'eu', flag: '🇮🇹', label: '義語',   name: '歐洲語系' },
    pt: { code: 'pt', group: 'eu', flag: '🇵🇹', label: '葡語',   name: '歐洲語系' },
    nl: { code: 'nl', group: 'eu', flag: '🇳🇱', label: '荷語',   name: '歐洲語系' },
    zh: { code: 'zh', group: 'zh', flag: '🌏', label: '華語',   name: '海外華語圈' }
  };

  const PLATFORM_META = {
    bluesky:  { id: 'bluesky',  icon: '🦋', label: 'Bluesky',   css: 'fp-platform-bluesky' },
    mastodon: { id: 'mastodon', icon: '🐘', label: 'Mastodon',  css: 'fp-platform-mastodon' },
    flickr:   { id: 'flickr',   icon: '📷', label: 'Flickr 實拍', css: 'fp-platform-flickr' },
    reddit:   { id: 'reddit',   icon: '🟠', label: 'Reddit 討論', css: 'fp-platform-reddit' },
    news:     { id: 'news',     icon: '📰', label: '國際旅遊媒體', css: 'fp-platform-news' }
  };

  // 交通部觀光署公開來台客源國結構基準（誠實標註為官方年度結構基準，與即時社群聲量區隔）
  const OFFICIAL_INBOUND_BENCHMARKS = [
    { code: 'JP', flag: '🇯🇵', country: '日本', share: 17.6, topSpots: ['九份老街', '台北101', '永康街', '淡水老街', '日月潭'] },
    { code: 'HKMO', flag: '🇭🇰', country: '港澳', share: 16.8, topSpots: ['西門町', '逢甲夜市', '大稻埕', '墾丁大街', '阿里山'] },
    { code: 'KR', flag: '🇰🇷', country: '韓國', share: 13.4, topSpots: ['野柳地質公園', '十分天燈', '九份老街', '西門町', '北投溫泉'] },
    { code: 'US', flag: '🇺🇸', country: '美國與加拿大', share: 10.2, topSpots: ['台北101', '太魯閣', '故宮博物院', '饒河街夜市', '日月潭'] },
    { code: 'SEA', flag: '🇹🇭🇻🇳🇸🇬', country: '東南亞（泰/越/星/馬/菲/印）', share: 31.5, topSpots: ['西門町', '陽明山', '清境農場', '阿里山', '駁二藝術特區'] },
    { code: 'EU', flag: '🇪🇺', country: '歐洲與紐澳', share: 6.8, topSpots: ['太魯閣', '中正紀念堂', '安平古堡', '九份老街', '日月潭'] }
  ];

  // 台灣在地用語正規化詞典 (將機器翻譯偶發中國大陸用語轉為台灣習慣用詞)
  const TW_TERM_REPLACEMENTS = [
    [/视频/g, '影片'], [/視頻/g, '影片'],
    [/软件/g, '軟體'], [/軟件/g, '軟體'],
    [/硬件/g, '硬體'], [/信息/g, '資訊'],
    [/服务器/g, '伺服器'], [/服務器/g, '伺服器'],
    [/内存/g, '記憶體'], [/內存/g, '記憶體'],
    [/网络/g, '網路'], [/網絡/g, '網路'],
    [/默认/g, '預設'], [/默認/g, '預設'],
    [/支持/g, '支援'], [/联系/g, '聯絡'], [/聯繫/g, '聯絡'],
    [/质量/g, '品質'], [/質量/g, '品質'],
    [/公交车/g, '公車'], [/公交/g, '公車'],
    [/地铁/g, '捷運'], [/地鐵/g, '捷運'],
    [/出租车/g, '計程車'], [/出租車/g, '計程車'], [/打车/g, '叫計程車'], [/打車/g, '叫計程車'],
    [/高铁/g, '高鐵'], [/火车站/g, '火車站'],
    [/酒店/g, '飯店'], [/宾馆/g, '旅館'], [/賓館/g, '旅館'],
    [/土豆/g, '馬鈴薯'], [/菠萝/g, '鳳梨'], [/菠蘿/g, '鳳梨'],
    [/方便面/g, '泡麵'], [/方便麵/g, '泡麵'], [/冰激凌/g, '冰淇淋'],
    [/卫生间/g, '洗手間'], [/衛生間/g, '洗手間'],
    [/景区/g, '景點'], [/景區/g, '景點'],
    [/打卡点/g, '打卡景點'], [/拍照圣地/g, '拍照勝地'],
    [/网红/g, '人氣網美'], [/網紅/g, '人氣網美'],
    [/性价比/g, 'CP值'], [/性價比/g, 'CP值'],
    [/项目/g, '專案'], [/項目/g, '專案'],
    [/代码/g, '程式碼'], [/代碼/g, '程式碼'],
    [/数据/g, '資料'], [/數據/g, '資料'],
    [/台湾/g, '台灣'], [/台北/g, '台北'], [/台中/g, '台中'], [/台南/g, '台南'], [/台东/g, '台東']
  ];

  function normalizeTaiwanChinese(text) {
    if (!text) return '';
    let out = String(text).trim();
    for (let i = 0; i < TW_TERM_REPLACEMENTS.length; i++) {
      out = out.replace(TW_TERM_REPLACEMENTS[i][0], TW_TERM_REPLACEMENTS[i][1]);
    }
    return out;
  }

  function detectLanguage(text, hint) {
    const h = String(hint || '').toLowerCase().split(/[-_]/)[0];
    const s = String(text || '');
    if (/[\u3040-\u309f\u30a0-\u30ff]/.test(s)) return 'ja';
    if (/[\uac00-\ud7af\u1100-\u11ff]/.test(s)) return 'ko';
    if (/[\u0e00-\u0e7f]/.test(s)) return 'th';
    if (/[ăđơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i.test(s)) return 'vi';
    if (LANG_META[h]) return h;
    if (/\b(liburan|wisata|makan|enak|jalan|bandara|taiwan\s+bagus|keren)\b/i.test(s)) return 'id';
    if (/\b(voyage|magnifique|merci|bonjour|très|à taipei)\b/i.test(s)) return 'fr';
    if (/\b(reise|wunderschön|danke|sehenswürdigkeiten|flughafen)\b/i.test(s)) return 'de';
    if (/\b(viaje|hermoso|gracias|comida|mercado nocturno)\b/i.test(s)) return 'es';
    const cjkCount = (s.match(/[\u4e00-\u9fff]/g) || []).length;
    if (cjkCount >= 4 && cjkCount / Math.max(1, s.replace(/\s+/g, '').length) > 0.25) return 'zh';
    return 'en';
  }

  function isLikelyTraditionalChinese(text) {
    if (!text) return false;
    const s = String(text).trim();
    const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
    const hasKanaHangul = /[\u3040-\u30ff\uac00-\ud7af\u0e00-\u0e7f]/.test(s);
    if (hasKanaHangul) return false;
    const hasSimplifiedOnly = /[这为发说时过经进还动头开么给来对国门点东车马见长问书]/.test(s);
    return !hasSimplifiedOnly && cjk >= 6 && cjk / Math.max(1, s.replace(/\s+/g, '').length) >= 0.45;
  }

  /* --------------------------------------------------------------------------
   * 五、台灣 49 大人氣觀光景點完整字典 (與後端 foreign-pulse-engine.js ID 100% 對齊)
   * -------------------------------------------------------------------------- */
  const TAIWAN_SPOTS_CATALOG = [
    // 北部 (25)
    { id: 'taipei-101', name: '台北101', en: 'Taipei 101', city: '台北市', region: 'north', lat: 25.033964, lon: 121.564472, keywords: ['台北101', 'taipei 101', 'taipei101', 'タイペイ101', '타이베이101', '타이베이 101', '信義區', 'xinyi'], camKeywords: ['101', '象山', '信義', '市府'] },
    { id: 'ximending', name: '西門町', en: 'Ximending', city: '台北市', region: 'north', lat: 25.042233, lon: 121.507036, keywords: ['西門町', 'ximending', 'ximen', '西門', 'シーメン', '시먼딩', '시먼'], camKeywords: ['西門', '萬華', '中華路', '北門'] },
    { id: 'jiufen', name: '九份老街', en: 'Jiufen Old Street', city: '新北市', region: 'north', lat: 25.10988, lon: 121.84519, keywords: ['九份', 'jiufen', '九分', 'キュウフン', '지우펀', '阿妹茶樓', 'amei teahouse'], camKeywords: ['九份', '瑞芳', '金瓜石'] },
    { id: 'shifen', name: '十分老街', en: 'Shifen Old Street', city: '新北市', region: 'north', lat: 25.04259, lon: 121.77688, keywords: ['十分', 'shifen', 'sky lantern', 'シーフェン', '스펀', '天燈'], camKeywords: ['十分', '平溪', '天燈'] },
    { id: 'shilin-night-market', name: '士林夜市', en: 'Shilin Night Market', city: '台北市', region: 'north', lat: 25.08799, lon: 121.52414, keywords: ['士林夜市', 'shilin', 'シーリン', '스린', '스린야시장'], camKeywords: ['士林', '劍潭', '圓山'] },
    { id: 'raohe-night-market', name: '饒河街夜市', en: 'Raohe Street Night Market', city: '台北市', region: 'north', lat: 25.05092, lon: 121.57756, keywords: ['饒河', 'raohe', '饒河街', 'ラオ허', '라오허제', '라오허'], camKeywords: ['饒河', '松山', '彩虹橋'] },
    { id: 'ningxia-night-market', name: '寧夏夜市', en: 'Ningxia Night Market', city: '台北市', region: 'north', lat: 25.05586, lon: 121.51531, keywords: ['寧夏夜市', 'ningxia', '寧夏', 'ニンシャー', '닝샤'], camKeywords: ['寧夏', '大同', '大稻埕'] },
    { id: 'dadaocheng', name: '大稻埕碼頭', en: 'Dadaocheng Wharf', city: '台北市', region: 'north', lat: 25.05664, lon: 121.50819, keywords: ['大稻埕', '迪化街', 'dadaocheng', 'dihua', 'ディーホア', '다다오청', '디화제'], camKeywords: ['大稻埕', '迪化', '延平'] },
    { id: 'beitou', name: '北投溫泉', en: 'Beitou Hot Springs', city: '台北市', region: 'north', lat: 25.13694, lon: 121.50656, keywords: ['北投', 'beitou', '地熱谷', 'ベイトウ', '베이터우'], camKeywords: ['北投', '關渡', '陽明山'] },
    { id: 'tamsui', name: '淡水老街', en: 'Tamsui Old Street', city: '新北市', region: 'north', lat: 25.17056, lon: 121.43984, keywords: ['淡水', 'tamsui', 'danshui', '漁人碼頭', 'たんすい', '단수이'], camKeywords: ['淡水', '漁人碼頭', '八里'] },
    { id: 'yehliu', name: '野柳地質公園', en: 'Yehliu Geopark', city: '新北市', region: 'north', lat: 25.20636, lon: 121.69049, keywords: ['野柳', 'yehliu', 'queen\'s head', '女王頭', 'イェリウ', '예류'], camKeywords: ['野柳', '金山', '萬里', '中角灣'] },
    { id: 'npm', name: '國立故宮博物院', en: 'National Palace Museum', city: '台北市', region: 'north', lat: 25.10236, lon: 121.54849, keywords: ['故宮', 'palace museum', '国立故宮', '고궁박물원'], camKeywords: ['故宮', '外雙溪', '士林', '劍潭山'] },
    { id: 'cks-memorial', name: '中正紀念堂', en: 'Chiang Kai-shek Memorial Hall', city: '台北市', region: 'north', lat: 25.03556, lon: 121.51972, keywords: ['中正紀念堂', 'chiang kai-shek', 'cks memorial', 'liberty square', '自由廣場', '중정기념당'], camKeywords: ['中正紀念堂', '自由廣場', '小南門'] },
    { id: 'longshan-temple', name: '艋舺龍山寺', en: 'Lungshan Temple', city: '台北市', region: 'north', lat: 25.03715, lon: 121.49991, keywords: ['龍山寺', 'longshan', 'lungshan', 'りゅうざんじ', '용산사', '萬華', 'wanhua'], camKeywords: ['龍山寺', '萬華', '艋舺'] },
    { id: 'yongkang-street', name: '永康街', en: 'Yongkang Street', city: '台北市', region: 'north', lat: 25.03298, lon: 121.52958, keywords: ['永康街', 'yongkang', '鼎泰豐', 'din tai fung', '융캉제'], camKeywords: ['永康', '東門', '大安'] },
    { id: 'xiangshan', name: '象山步道', en: 'Elephant Mountain', city: '台北市', region: 'north', lat: 25.02731, lon: 121.57613, keywords: ['象山', 'xiangshan', 'elephant mountain', '샹산'], camKeywords: ['象山', '101', '信義'] },
    { id: 'yangmingshan', name: '陽明山', en: 'Yangmingshan National Park', city: '台北市', region: 'north', lat: 25.19422, lon: 121.56091, keywords: ['陽明山', 'yangmingshan', '擎天崗', '竹子湖', '양명산'], camKeywords: ['陽明山', '擎天崗', '冷水坑', '竹子湖'] },
    { id: 'pingxi', name: '平溪', en: 'Pingxi', city: '新北市', region: 'north', lat: 25.02568, lon: 121.73895, keywords: ['平溪', 'pingxi', '핑시', '猴硐', 'houtong'], camKeywords: ['平溪', '十分', '瑞芳'] },
    { id: 'keelung-miaokou', name: '基隆廟口夜市', en: 'Keelung Miaokou Night Market', city: '基隆市', region: 'north', lat: 25.12826, lon: 121.74361, keywords: ['基隆', 'keelung', '廟口', '正濱', '和平島', '지룽'], camKeywords: ['基隆', '和平島', '正濱', '潮境'] },
    { id: 'taoyuan-airport', name: '桃園機場／青埔', en: 'Taoyuan Airport / Qingpu', city: '桃園市', region: 'north', lat: 25.07965, lon: 121.23422, keywords: ['桃園機場', 'taoyuan airport', 'tpe airport', '青埔', 'xpark', '華泰名品城', '타오위안'], camKeywords: ['桃園國際機場', '桃園機場', '青埔'] },
    { id: 'daxi-old-street', name: '桃園大溪老街', en: 'Daxi Old Street', city: '桃園市', region: 'north', lat: 24.88424, lon: 121.28775, keywords: ['大溪', 'daxi', '石門水庫', '拉拉山', '小烏來'], camKeywords: ['大溪', '石門水庫', '拉拉山', '小烏來'] },
    { id: 'hsinchu-chenghuang', name: '新竹城隍廟', en: 'Hsinchu City God Temple', city: '新竹市', region: 'north', lat: 24.80459, lon: 120.96608, keywords: ['新竹', 'hsinchu', '城隍廟', '南寮'], camKeywords: ['新竹', '城隍廟', '南寮'] },
    { id: 'jiaoxi', name: '宜蘭礁溪溫泉', en: 'Jiaoxi Hot Springs', city: '宜蘭縣', region: 'north', lat: 24.82735, lon: 121.77124, keywords: ['宜蘭', 'yilan', '礁溪', 'jiaoxi', '烏石港', '龜山島', '이란'], camKeywords: ['礁溪', '頭城', '外澳', '烏石港', '宜蘭'] },
    { id: 'luodong-night-market', name: '羅東夜市', en: 'Luodong Night Market', city: '宜蘭縣', region: 'north', lat: 24.67668, lon: 121.76904, keywords: ['羅東', 'luodong', '太平山', '蘇澳'], camKeywords: ['羅東', '太平山', '蘇澳', '宜蘭'] },
    { id: 'huashan-1914', name: '華山1914文創園區', en: 'Huashan 1914 Creative Park', city: '台北市', region: 'north', lat: 25.04413, lon: 121.52936, keywords: ['華山', 'huashan 1914', 'huashan'], camKeywords: ['華山', '忠孝', '台北'] },
    { id: 'maokong', name: '貓空纜車', en: 'Maokong Gondola', city: '台北市', region: 'north', lat: 24.96859, lon: 121.58821, keywords: ['貓空', 'maokong', '木柵'], camKeywords: ['貓空', '文山', '木柵'] },

    // 中部 (8)
    { id: 'fengjia-night-market', name: '逢甲夜市', en: 'Fengjia Night Market', city: '台中市', region: 'central', lat: 24.17954, lon: 120.64622, keywords: ['逢甲', 'fengjia', 'feng chia', '台中', 'taichung', '타이중'], camKeywords: ['逢甲', '望高寮', '台中'] },
    { id: 'gaomei-wetlands', name: '高美濕地', en: 'Gaomei Wetlands', city: '台中市', region: 'central', lat: 24.31173, lon: 120.54984, keywords: ['高美濕地', 'gaomei', '高美湿地', '가오메이'], camKeywords: ['高美', '濕地', '清水', '台中'] },
    { id: 'miyahara', name: '台中宮原眼科', en: 'Miyahara', city: '台中市', region: 'central', lat: 24.13777, lon: 120.68352, keywords: ['宮原眼科', 'miyahara', '審計新村', '彩虹眷村', 'rainbow village', '미야하라'], camKeywords: ['台中車站', '望高寮', '台中'] },
    { id: 'sun-moon-lake', name: '日月潭', en: 'Sun Moon Lake', city: '南投縣', region: 'central', lat: 23.85886, lon: 120.91594, keywords: ['日月潭', 'sun moon lake', 'sunmoonlake', 'にちげつたん', '르웨탄'], camKeywords: ['日月潭', '伊達邵', '文武廟', '向山'] },
    { id: 'cingjing', name: '清境農場', en: 'Cingjing Farm', city: '南投縣', region: 'central', lat: 24.05815, lon: 121.16288, keywords: ['清境', 'cingjing', 'qingjing', '合歡山', 'hehuanshan', '武嶺', 'wuling', '칭징'], camKeywords: ['清境', '合歡山', '武嶺', '昆陽'] },
    { id: 'lukang', name: '鹿港老街', en: 'Lukang Old Street', city: '彰化縣', region: 'central', lat: 24.05666, lon: 120.43269, keywords: ['鹿港', 'lukang', '彰化', 'changhua'], camKeywords: ['鹿港', '彰化', '八卦山'] },
    { id: 'alishan', name: '阿里山', en: 'Alishan', city: '嘉義縣', region: 'central', lat: 23.51053, lon: 120.80279, keywords: ['阿里山', 'alishan', 'ありさん', '아리산', '奮起湖'], camKeywords: ['阿里山', '二延平', '奮起湖', '隙頂'] },
    { id: 'chiayi-wenhua', name: '嘉義文化路夜市', en: 'Chiayi Wenhua Road Night Market', city: '嘉義市', region: 'central', lat: 23.47934, lon: 120.44965, keywords: ['嘉義', 'chiayi', '文化路夜市', '火雞肉飯'], camKeywords: ['嘉義', '阿里山', '太平雲梯'] },

    // 南部 (8)
    { id: 'anping-fort', name: '台南安平古堡', en: 'Anping Old Fort', city: '台南市', region: 'south', lat: 23.00147, lon: 120.16059, keywords: ['安平', 'anping', '台南', 'tainan', '타이난', '臺南'], camKeywords: ['安平', '黃金海岸', '台南'] },
    { id: 'shennong-guohua', name: '神農街／國華街', en: 'Shennong & Guohua Street', city: '台南市', region: 'south', lat: 22.99744, lon: 120.19657, keywords: ['神農街', 'shennong', '國華街', '林百貨', '花園夜市'], camKeywords: ['府城', '中西區', '台南'] },
    { id: 'chihkan-tower', name: '赤崁樓', en: 'Chihkan Tower', city: '台南市', region: 'south', lat: 22.99748, lon: 120.20254, keywords: ['赤崁樓', 'chihkan'], camKeywords: ['中西區', '府城', '台南'] },
    { id: 'pier-2', name: '高雄駁二藝術特區', en: 'Pier-2 Art Center', city: '高雄市', region: 'south', lat: 22.62003, lon: 120.28163, keywords: ['駁二', 'pier-2', 'pier 2', '高雄', 'kaohsiung', '가오슝', '愛河', 'love river', '大港橋'], camKeywords: ['駁二', '大港橋', '愛河灣', '壽山', '高雄'] },
    { id: 'lotus-pond', name: '蓮池潭', en: 'Lotus Pond', city: '高雄市', region: 'south', lat: 22.68122, lon: 120.29232, keywords: ['蓮池潭', 'lotus pond', '龍虎塔', 'dragon and tiger', '용호탑'], camKeywords: ['蓮池潭', '龍虎塔', '左營'] },
    { id: 'liuhe-night-market', name: '六合夜市', en: 'Liuhe Night Market', city: '高雄市', region: 'south', lat: 22.63222, lon: 120.29915, keywords: ['六合夜市', 'liuhe', '瑞豐夜市', 'ruifeng', '美麗島', 'formosa boulevard'], camKeywords: ['六合', '美麗島', '壽山', '高雄'] },
    { id: 'cijin', name: '旗津', en: 'Cijin Island', city: '高雄市', region: 'south', lat: 22.61306, lon: 120.26835, keywords: ['旗津', 'cijin', 'qijin', '西子灣', 'sizihwan', '치진'], camKeywords: ['旗津', '壽山', '西子灣'] },
    { id: 'kenting', name: '墾丁大街', en: 'Kenting Street', city: '屏東縣', region: 'south', lat: 21.94538, lon: 120.79886, keywords: ['墾丁', 'kenting', '鵝鑾鼻', '南灣', '白沙灣', '恆春', '컨딩'], camKeywords: ['墾丁', '南灣', '船帆石', '屏東'] },

    // 東部 (4)
    { id: 'taroko', name: '太魯閣國家公園', en: 'Taroko Gorge', city: '花蓮縣', region: 'east', lat: 24.15861, lon: 121.62139, keywords: ['太魯閣', 'taroko', '花蓮', 'hualien', 'タロコ', '타로코', '화롄'], camKeywords: ['太魯閣', '清水斷崖', '七星潭', '花蓮'] },
    { id: 'qixingtan', name: '七星潭', en: 'Qixingtan Beach', city: '花蓮縣', region: 'east', lat: 24.02776, lon: 121.62857, keywords: ['七星潭', 'qixingtan', 'chisingtan', '치싱탄', '東大門夜市'], camKeywords: ['七星潭', '石梯坪', '花蓮'] },
    { id: 'duoliang-station', name: '台東多良車站', en: 'Duoliang Station', city: '台東縣', region: 'east', lat: 22.50712, lon: 120.96136, keywords: ['多良車站', 'duoliang', '三仙台', 'sanxiantai', '台東', 'taitung', '타이둥'], camKeywords: ['多良', '三仙台', '金樽', '台東'] },
    { id: 'brown-boulevard', name: '伯朗大道', en: 'Mr. Brown Avenue', city: '台東縣', region: 'east', lat: 23.09775, lon: 121.21319, keywords: ['池上', 'chishang', '伯朗大道', '鹿野高台'], camKeywords: ['池上', '天堂路', '南橫', '台東'] },

    // 離島 (3)
    { id: 'penghu-magong', name: '澎湖馬公', en: 'Penghu Magong', city: '澎湖縣', region: 'islands', lat: 23.56971, lon: 119.56645, keywords: ['澎湖', 'penghu', 'pescadores', '花火節', '七美', '펑후'], camKeywords: ['澎湖', '觀音亭', '跨海大橋'] },
    { id: 'kinmen', name: '金門', en: 'Kinmen', city: '金門縣', region: 'islands', lat: 24.43667, lon: 118.31861, keywords: ['金門', 'kinmen', 'quemoy', '진먼'], camKeywords: ['金門', '建功嶼', '慈湖'] },
    { id: 'matsu', name: '馬祖', en: 'Matsu Islands', city: '連江縣', region: 'islands', lat: 26.15731, lon: 119.93608, keywords: ['馬祖', 'matsu', '芹壁', '藍眼淚', 'blue tears'], camKeywords: ['馬祖', '南竿', '北竿'] }
  ];

  const SPOTS_BY_ID = new Map(TAIWAN_SPOTS_CATALOG.map((s) => [s.id, s]));

  // 預設台灣跨縣市熱門旅人移動走廊（僅在即時貼文共現數不足時作為輔助參考，會誠實標註來源）
  const BASELINE_CORRIDORS = [
    { from: 'taoyuan-airport', to: 'ximending', label: '桃機 ⇄ 西門町 機捷核心門戶' },
    { from: 'taipei-101', to: 'jiufen', label: '台北101 ⇄ 九份山城 北海岸經典線' },
    { from: 'jiufen', to: 'shifen', label: '九份 ⇄ 十分平溪 東北角鐵道線' },
    { from: 'taipei-101', to: 'sun-moon-lake', label: '台北 ⇄ 日月潭 高鐵中台灣山湖線' },
    { from: 'sun-moon-lake', to: 'alishan', label: '日月潭 ⇄ 阿里山 高山縱走線' },
    { from: 'anping-fort', to: 'pier-2', label: '台南古都 ⇄ 高雄駁二 南台灣雙城線' },
    { from: 'pier-2', to: 'kenting', label: '高雄 ⇄ 墾丁 國境之南海岸線' },
    { from: 'taipei-101', to: 'taroko', label: '台北 ⇄ 花蓮太魯閣 東部山海線' }
  ];

  /* --------------------------------------------------------------------------
   * 六、精簡全球 125+ 主要城市與國家地理詞典 (供非本機模式世界航跡推論使用)
   * -------------------------------------------------------------------------- */
  const WORLD_PLACES = [
    // 台灣通稱 (若有具體台灣景點會優先命中具體景點)
    { name: '台灣台北', country: '台灣', cc: 'TW', flag: '🇹🇼', lat: 25.0330, lon: 121.5654, isTaiwan: true, kw: ['taipei', '台北', '臺北', '타이베이', 'タイペイ'] },
    { name: '台灣（全島）', country: '台灣', cc: 'TW', flag: '🇹🇼', lat: 23.6978, lon: 120.9605, isTaiwan: true, kw: ['taiwan', '台灣', '臺灣', '台湾', '대만', 'ไต้หวัน'] },
    // 日本
    { name: '東京', country: '日本', cc: 'JP', flag: '🇯🇵', lat: 35.6762, lon: 139.6503, kw: ['tokyo', '東京', 'shibuya', 'shinjuku', '渋谷', '新宿', '浅草', 'asakusa', '도쿄'] },
    { name: '大阪', country: '日本', cc: 'JP', flag: '🇯🇵', lat: 34.6937, lon: 135.5023, kw: ['osaka', '大阪', 'dotonbori', '道頓堀', '오사카'] },
    { name: '京都', country: '日本', cc: 'JP', flag: '🇯🇵', lat: 35.0116, lon: 135.7681, kw: ['kyoto', '京都', '祇園', '嵐山', '교토'] },
    { name: '福岡', country: '日本', cc: 'JP', flag: '🇯🇵', lat: 33.5902, lon: 130.4017, kw: ['fukuoka', '福岡', '博多', 'hakata', '후쿠오카'] },
    { name: '札幌', country: '日本', cc: 'JP', flag: '🇯🇵', lat: 43.0618, lon: 141.3545, kw: ['sapporo', '札幌', 'hokkaido', '北海道', '삿포로'] },
    { name: '沖繩那霸', country: '日本', cc: 'JP', flag: '🇯🇵', lat: 26.2124, lon: 127.6809, kw: ['okinawa', '沖繩', '沖縄', 'naha', '那覇', '오키나와'] },
    { name: '名古屋', country: '日本', cc: 'JP', flag: '🇯🇵', lat: 35.1815, lon: 136.9066, kw: ['nagoya', '名古屋', '나고야'] },
    { name: '橫濱', country: '日本', cc: 'JP', flag: '🇯🇵', lat: 35.4437, lon: 139.6380, kw: ['yokohama', '横浜', '橫濱'] },
    { name: '神戶', country: '日本', cc: 'JP', flag: '🇯🇵', lat: 34.6901, lon: 135.1955, kw: ['kobe', '神戸', '神戶'] },
    { name: '廣島', country: '日本', cc: 'JP', flag: '🇯🇵', lat: 34.3853, lon: 132.4553, kw: ['hiroshima', '広島', '廣島', '宮島'] },
    { name: '仙台', country: '日本', cc: 'JP', flag: '🇯🇵', lat: 38.2682, lon: 140.8694, kw: ['sendai', '仙台'] },
    // 韓國
    { name: '首爾', country: '韓國', cc: 'KR', flag: '🇰🇷', lat: 37.5665, lon: 126.9780, kw: ['seoul', '首爾', '서울', 'ソウル', 'hongdae', 'gangnam', 'myeongdong', '명동', '홍대'] },
    { name: '釜山', country: '韓國', cc: 'KR', flag: '🇰🇷', lat: 35.1796, lon: 129.0756, kw: ['busan', '釜山', '부산', 'プサン', 'haeundae'] },
    { name: '濟州島', country: '韓國', cc: 'KR', flag: '🇰🇷', lat: 33.4996, lon: 126.5312, kw: ['jeju', '濟州', '제주'] },
    { name: '仁川', country: '韓國', cc: 'KR', flag: '🇰🇷', lat: 37.4563, lon: 126.7052, kw: ['incheon', '仁川', '인천'] },
    // 港澳中與東亞
    { name: '香港', country: '香港', cc: 'HK', flag: '🇭🇰', lat: 22.3193, lon: 114.1694, kw: ['hong kong', 'hongkong', '香港', '홍콩', 'kowloon', '九龍'] },
    { name: '澳門', country: '澳門', cc: 'MO', flag: '🇲🇴', lat: 22.1987, lon: 113.5439, kw: ['macau', 'macao', '澳門', '마카오'] },
    { name: '上海', country: '中國', cc: 'CN', flag: '🇨🇳', lat: 31.2304, lon: 121.4737, kw: ['shanghai', '上海', '상하이'] },
    { name: '北京', country: '中國', cc: 'CN', flag: '🇨🇳', lat: 39.9042, lon: 116.4074, kw: ['beijing', '北京', '베이징'] },
    // 東南亞
    { name: '新加坡', country: '新加坡', cc: 'SG', flag: '🇸🇬', lat: 1.3521, lon: 103.8198, kw: ['singapore', '新加坡', 'シンガポール', '싱가포르'] },
    { name: '曼谷', country: '泰國', cc: 'TH', flag: '🇹🇭', lat: 13.7563, lon: 100.5018, kw: ['bangkok', '曼谷', 'バンコク', '방콕', 'กรุงเทพ'] },
    { name: '清邁', country: '泰國', cc: 'TH', flag: '🇹🇭', lat: 18.7883, lon: 98.9853, kw: ['chiang mai', 'chiangmai', '清邁', 'เชียงใหม่'] },
    { name: '普吉島', country: '泰國', cc: 'TH', flag: '🇹🇭', lat: 7.8804, lon: 98.3923, kw: ['phuket', '普吉', 'ภูเก็ต'] },
    { name: '河內', country: '越南', cc: 'VN', flag: '🇻🇳', lat: 21.0285, lon: 105.8542, kw: ['hanoi', '河內', 'hà nội', '하노이'] },
    { name: '胡志明市', country: '越南', cc: 'VN', flag: '🇻🇳', lat: 10.8231, lon: 106.6297, kw: ['ho chi minh', 'saigon', '胡志明', 'hồ chí minh'] },
    { name: '峴港', country: '越南', cc: 'VN', flag: '🇻🇳', lat: 16.0544, lon: 108.2022, kw: ['da nang', 'danang', '峴港', 'đà nẵng', '다낭'] },
    { name: '吉隆坡', country: '馬來西亞', cc: 'MY', flag: '🇲🇾', lat: 3.1390, lon: 101.6869, kw: ['kuala lumpur', '吉隆坡', 'クアラルンプール', '쿠알라룸푸르'] },
    { name: '檳城', country: '馬來西亞', cc: 'MY', flag: '🇲🇾', lat: 5.4164, lon: 100.3327, kw: ['penang', '檳城'] },
    { name: '峇里島', country: '印尼', cc: 'ID', flag: '🇮🇩', lat: -8.3405, lon: 115.0920, kw: ['bali', '峇里島', 'バリ島', '발리'] },
    { name: '雅加達', country: '印尼', cc: 'ID', flag: '🇮🇩', lat: -6.2088, lon: 106.8456, kw: ['jakarta', '雅加達'] },
    { name: '馬尼拉', country: '菲律賓', cc: 'PH', flag: '🇵🇭', lat: 14.5995, lon: 120.9842, kw: ['manila', '馬尼拉', 'cebu', '宿霧'] },
    // 北美
    { name: '紐約', country: '美國', cc: 'US', flag: '🇺🇸', lat: 40.7128, lon: -74.0060, kw: ['new york', 'nyc', 'manhattan', 'brooklyn', '紐約', 'ニューヨーク', '뉴욕'] },
    { name: '舊金山', country: '美國', cc: 'US', flag: '🇺🇸', lat: 37.7749, lon: -122.4194, kw: ['san francisco', 'sf bay', '舊金山', 'サンフランシスコ'] },
    { name: '洛杉磯', country: '美國', cc: 'US', flag: '🇺🇸', lat: 34.0522, lon: -118.2437, kw: ['los angeles', 'hollywood', '洛杉磯', 'ロサンゼルス'] },
    { name: '西雅圖', country: '美國', cc: 'US', flag: '🇺🇸', lat: 47.6062, lon: -122.3321, kw: ['seattle', '西雅圖', 'シアトル'] },
    { name: '芝加哥', country: '美國', cc: 'US', flag: '🇺🇸', lat: 41.8781, lon: -87.6298, kw: ['chicago', '芝加哥'] },
    { name: '夏威夷檀香山', country: '美國', cc: 'US', flag: '🇺🇸', lat: 21.3069, lon: -157.8583, kw: ['hawaii', 'honolulu', '夏威夷', 'ハワイ'] },
    { name: '波士頓', country: '美國', cc: 'US', flag: '🇺🇸', lat: 42.3601, lon: -71.0589, kw: ['boston', '波士頓'] },
    { name: '溫哥華', country: '加拿大', cc: 'CA', flag: '🇨🇦', lat: 49.2827, lon: -123.1207, kw: ['vancouver', '溫哥華', 'バンクーバー'] },
    { name: '多倫多', country: '加拿大', cc: 'CA', flag: '🇨🇦', lat: 43.6532, lon: -79.3832, kw: ['toronto', '多倫多'] },
    // 歐洲
    { name: '倫敦', country: '英國', cc: 'GB', flag: '🇬🇧', lat: 51.5074, lon: -0.1278, kw: ['london', '倫敦', 'ロンドン', '런던'] },
    { name: '愛丁堡', country: '英國', cc: 'GB', flag: '🇬🇧', lat: 55.9533, lon: -3.1883, kw: ['edinburgh', 'scotland', '愛丁堡'] },
    { name: '巴黎', country: '法國', cc: 'FR', flag: '🇫🇷', lat: 48.8566, lon: 2.3522, kw: ['paris', '巴黎', 'パリ', '파리'] },
    { name: '柏林', country: '德國', cc: 'DE', flag: '🇩🇪', lat: 52.5200, lon: 13.4050, kw: ['berlin', '柏林', 'ベルリン'] },
    { name: '慕尼黑', country: '德國', cc: 'DE', flag: '🇩🇪', lat: 48.1351, lon: 11.5820, kw: ['munich', 'münchen', '慕尼黑'] },
    { name: '法蘭克福', country: '德國', cc: 'DE', flag: '🇩🇪', lat: 50.1109, lon: 8.6821, kw: ['frankfurt', '法蘭克福'] },
    { name: '阿姆斯特丹', country: '荷蘭', cc: 'NL', flag: '🇳🇱', lat: 52.3676, lon: 4.9041, kw: ['amsterdam', '阿姆斯特丹'] },
    { name: '羅馬', country: '義大利', cc: 'IT', flag: '🇮🇹', lat: 41.9028, lon: 12.4964, kw: ['rome', 'roma', '羅馬'] },
    { name: '米蘭', country: '義大利', cc: 'IT', flag: '🇮🇹', lat: 45.4642, lon: 9.1900, kw: ['milan', 'milano', '米蘭'] },
    { name: '巴塞隆納', country: '西班牙', cc: 'ES', flag: '🇪🇸', lat: 41.3874, lon: 2.1686, kw: ['barcelona', '巴塞隆納'] },
    { name: '馬德里', country: '西班牙', cc: 'ES', flag: '🇪🇸', lat: 40.4168, lon: -3.7038, kw: ['madrid', '馬德里'] },
    { name: '蘇黎世', country: '瑞士', cc: 'CH', flag: '🇨🇭', lat: 47.3769, lon: 8.5417, kw: ['zurich', 'zürich', 'switzerland', '蘇黎世'] },
    { name: '維也納', country: '奧地利', cc: 'AT', flag: '🇦🇹', lat: 48.2082, lon: 16.3738, kw: ['vienna', 'wien', '維也納'] },
    { name: '布拉格', country: '捷克', cc: 'CZ', flag: '🇨🇿', lat: 50.0755, lon: 14.4378, kw: ['prague', 'praha', '布拉格'] },
    { name: '斯德哥爾摩', country: '瑞典', cc: 'SE', flag: '🇸🇪', lat: 59.3293, lon: 18.0686, kw: ['stockholm', '斯德哥爾摩'] },
    { name: '里斯本', country: '葡萄牙', cc: 'PT', flag: '🇵🇹', lat: 38.7223, lon: -9.1393, kw: ['lisbon', 'lisboa', '里斯本'] },
    // 紐澳與其他
    { name: '雪梨', country: '澳洲', cc: 'AU', flag: '🇦🇺', lat: -33.8688, lon: 151.2093, kw: ['sydney', '雪梨', 'シドニー', '시드니'] },
    { name: '墨爾本', country: '澳洲', cc: 'AU', flag: '🇦🇺', lat: -37.8136, lon: 144.9631, kw: ['melbourne', '墨爾本'] },
    { name: '布里斯本', country: '澳洲', cc: 'AU', flag: '🇦🇺', lat: -27.4698, lon: 153.0251, kw: ['brisbane', '布里斯本'] },
    { name: '奧克蘭', country: '紐西蘭', cc: 'NZ', flag: '🇳🇿', lat: -36.8509, lon: 174.7645, kw: ['auckland', 'new zealand', '奧克蘭', '紐西蘭'] },
    { name: '杜拜', country: '阿聯', cc: 'AE', flag: '🇦🇪', lat: 25.2048, lon: 55.2708, kw: ['dubai', '杜拜'] },
    { name: '伊斯坦堡', country: '土耳其', cc: 'TR', flag: '🇹🇷', lat: 41.0082, lon: 28.9784, kw: ['istanbul', '伊斯坦堡'] }
  ];

  function keywordMatches(haystackLower, kw) {
    const k = String(kw || '').toLowerCase();
    if (!k) return false;
    if (/^[a-z0-9\s'-]+$/.test(k)) {
      const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(haystackLower);
    }
    return haystackLower.includes(k);
  }

  function detectSpotsInText(text) {
    const lower = String(text || '').toLowerCase();
    if (!lower) return [];
    const found = [];
    for (let i = 0; i < TAIWAN_SPOTS_CATALOG.length; i++) {
      const spot = TAIWAN_SPOTS_CATALOG[i];
      for (let j = 0; j < spot.keywords.length; j++) {
        if (keywordMatches(lower, spot.keywords[j])) {
          found.push(spot);
          break;
        }
      }
      if (found.length >= 4) break;
    }
    return found;
  }

  function detectWorldPlaceInText(text) {
    const twSpots = detectSpotsInText(text);
    if (twSpots.length > 0) {
      const s = twSpots[0];
      return {
        name: s.name,
        country: '台灣',
        cc: 'TW',
        flag: '🇹🇼',
        lat: s.lat,
        lon: s.lon,
        isTaiwan: true,
        spotId: s.id
      };
    }
    const lower = String(text || '').toLowerCase();
    if (!lower) return null;
    for (let i = 0; i < WORLD_PLACES.length; i++) {
      const p = WORLD_PLACES[i];
      for (let j = 0; j < p.kw.length; j++) {
        if (keywordMatches(lower, p.kw[j])) {
          return {
            name: p.name,
            country: p.country,
            cc: p.cc,
            flag: p.flag,
            lat: p.lat,
            lon: p.lon,
            isTaiwan: Boolean(p.isTaiwan)
          };
        }
      }
    }
    return null;
  }

  /* --------------------------------------------------------------------------
   * 七、本機儲存：BYOK 金鑰與四層翻譯快取
   * -------------------------------------------------------------------------- */
  function loadByokKeys() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.byok);
      const parsed = raw ? JSON.parse(raw) : {};
      return {
        googlePlacesKey: String(parsed.googlePlacesKey || '').trim(),
        deeplKey: String(parsed.deeplKey || '').trim(),
        naverClientId: String(parsed.naverClientId || '').trim(),
        naverClientSecret: String(parsed.naverClientSecret || '').trim()
      };
    } catch (_) {
      return { googlePlacesKey: '', deeplKey: '', naverClientId: '', naverClientSecret: '' };
    }
  }

  function saveByokKeys(keys) {
    try {
      localStorage.setItem(STORAGE_KEYS.byok, JSON.stringify({
        googlePlacesKey: String(keys.googlePlacesKey || '').trim(),
        deeplKey: String(keys.deeplKey || '').trim(),
        naverClientId: String(keys.naverClientId || '').trim(),
        naverClientSecret: String(keys.naverClientSecret || '').trim()
      }));
    } catch (_) {}
  }

  function loadTranslateCacheMap() {
    const map = new Map();
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.translateCache);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          for (let i = 0; i < arr.length; i++) {
            const pair = arr[i];
            if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
              map.set(pair[0], pair[1]);
            }
          }
        }
      }
    } catch (_) {}
    return map;
  }

  const translateCacheMap = loadTranslateCacheMap();
  const translateInFlight = new Map();

  function persistTranslateCache() {
    try {
      while (translateCacheMap.size > MAX_TRANSLATE_CACHE) {
        const oldest = translateCacheMap.keys().next().value;
        if (oldest === undefined) break;
        translateCacheMap.delete(oldest);
      }
      localStorage.setItem(STORAGE_KEYS.translateCache, JSON.stringify(Array.from(translateCacheMap.entries())));
    } catch (_) {}
  }

  function makeTranslateKey(text, srcLang) {
    const clean = String(text || '').trim().slice(0, 600);
    return `${srcLang || 'auto'}::${clean}`;
  }

  async function translateWithChromeBuiltIn(text, srcLang) {
    try {
      const api = global.Translator || (global.ai && global.ai.translator);
      if (!api || typeof api.create !== 'function') return '';
      const src = (srcLang && srcLang !== 'auto') ? srcLang : detectLanguage(text);
      if (!src || src === 'zh') return '';
      if (typeof api.availability === 'function') {
        const avail = await api.availability({ sourceLanguage: src, targetLanguage: 'zh-Hant' });
        if (avail !== 'available' && avail !== 'readily') return '';
      }
      const translator = await api.create({ sourceLanguage: src, targetLanguage: 'zh-Hant' });
      if (!translator || typeof translator.translate !== 'function') return '';
      const out = await translator.translate(text);
      if (typeof translator.destroy === 'function') {
        try { translator.destroy(); } catch (_) {}
      }
      return String(out || '').trim();
    } catch (_) {
      return '';
    }
  }

  async function translateViaLocalNode(text, srcLang, deeplKey) {
    try {
      const resp = await fetchWithTimeout('/api/foreign-pulse/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          texts: [text],
          text,
          sourceLang: srcLang || 'auto',
          targetLang: 'zh-TW',
          deeplKey: deeplKey || undefined
        })
      }, 10000);
      if (!resp.ok) return '';
      const data = await resp.json();
      const firstFromArr = Array.isArray(data.translations) && data.translations[0] ? data.translations[0] : '';
      return String(firstFromArr || data.translatedText || data.translated || data.text || '').trim();
    } catch (_) {
      return '';
    }
  }

  async function translateViaGoogleGtx(text, srcLang) {
    try {
      const sl = (srcLang && srcLang !== 'auto') ? srcLang : 'auto';
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=zh-TW&dt=t&q=${encodeURIComponent(text.slice(0, 1200))}`;
      const resp = await fetchWithTimeout(url, { method: 'GET' }, 9000);
      if (!resp.ok) return '';
      const data = await resp.json();
      if (Array.isArray(data) && Array.isArray(data[0])) {
        return data[0].map((seg) => (Array.isArray(seg) ? seg[0] : '')).join('').trim();
      }
      return '';
    } catch (_) {
      return '';
    }
  }

  async function translateViaMyMemory(text, srcLang) {
    try {
      const src = (srcLang && srcLang !== 'auto') ? srcLang : detectLanguage(text);
      if (src === 'zh') return text;
      const chunks = [];
      const clean = String(text).trim().slice(0, 1400);
      for (let i = 0; i < clean.length; i += 440) {
        chunks.push(clean.slice(i, i + 440));
      }
      const results = [];
      for (let i = 0; i < chunks.length; i++) {
        const pair = `${src}|zh-TW`;
        const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(chunks[i])}&langpair=${encodeURIComponent(pair)}`;
        const resp = await fetchWithTimeout(url, { method: 'GET' }, 9000);
        if (!resp.ok) break;
        const data = await resp.json();
        const t = data && data.responseData && data.responseData.translatedText ? String(data.responseData.translatedText).trim() : '';
        if (t && !/^MYMEMORY WARNING/i.test(t)) {
          results.push(t);
        }
      }
      return results.join(' ').trim();
    } catch (_) {
      return '';
    }
  }

  async function translateText(rawText, srcLang) {
    const clean = String(rawText || '').trim();
    if (!clean) return '';
    if (isLikelyTraditionalChinese(clean)) {
      return normalizeTaiwanChinese(clean);
    }

    const detected = (srcLang && srcLang !== 'auto') ? srcLang : detectLanguage(clean);
    const cacheKey = makeTranslateKey(clean, detected);
    if (translateCacheMap.has(cacheKey)) {
      const hit = translateCacheMap.get(cacheKey);
      translateCacheMap.delete(cacheKey);
      translateCacheMap.set(cacheKey, hit);
      return hit;
    }

    if (translateInFlight.has(cacheKey)) {
      return translateInFlight.get(cacheKey);
    }

    const job = (async () => {
      let translated = '';
      const byok = loadByokKeys();

      // L0: Chrome Built-in 地端 Translator API
      translated = await translateWithChromeBuiltIn(clean, detected);

      // L1: 本機 Node 代理（支援 BYOK DeepL Key）
      if (!translated && isLocalNode) {
        translated = await translateViaLocalNode(clean, detected, byok.deeplKey);
      }

      // L2: Android App 透過 OkHttp 免 CORS 直連 Google GTX
      if (!translated && isAndroidApp) {
        translated = await translateViaGoogleGtx(clean, detected);
      }

      // L3: GitHub Pages / 通用瀏覽器降級 MyMemory (原生支援 CORS)
      if (!translated) {
        translated = await translateViaMyMemory(clean, detected);
      }

      if (translated) {
        const finalZh = normalizeTaiwanChinese(translated);
        translateCacheMap.set(cacheKey, finalZh);
        persistTranslateCache();
        return finalZh;
      }
      return '';
    })();

    translateInFlight.set(cacheKey, job);
    try {
      return await job;
    } finally {
      translateInFlight.delete(cacheKey);
    }
  }

  /* --------------------------------------------------------------------------
   * 八、多源貼文正規化與前端直連採集器 (Bluesky / Mastodon / Flickr)
   * -------------------------------------------------------------------------- */
  function normalizePlatform(raw) {
    const p = String(raw || '').toLowerCase();
    if (p.includes('bsky') || p.includes('bluesky')) return 'bluesky';
    if (p.includes('mastodon') || p.includes('fedibird') || p.includes('mstdn') || p.includes('fediverse')) return 'mastodon';
    if (p.includes('flickr')) return 'flickr';
    if (p.includes('reddit')) return 'reddit';
    return 'news';
  }

  function normalizePost(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const platform = normalizePlatform(raw.platform || raw.source || raw.provider);
    const pMeta = PLATFORM_META[platform] || PLATFORM_META.news;
    const text = stripHtmlToText(raw.text || raw.content || raw.title || raw.body || '');
    if (!text) return null;

    const rawAuthor = raw.author && typeof raw.author === 'object' ? raw.author : {};
    const authorName = String(rawAuthor.displayName || rawAuthor.name || raw.authorName || raw.author || '旅人').trim() || '旅人';
    const authorHandle = String(rawAuthor.handle || rawAuthor.acct || rawAuthor.username || raw.authorHandle || '').trim();
    const authorId = String(rawAuthor.id || rawAuthor.did || raw.authorId || authorHandle || '').trim();
    const instance = String(rawAuthor.instance || raw.instance || (platform === 'mastodon' ? 'mastodon.social' : '')).trim();
    const profileUrl = sanitizeHttpUrl(rawAuthor.profileUrl || rawAuthor.url || raw.authorUrl || '');
    const avatar = sanitizeHttpUrl(rawAuthor.avatar || raw.authorAvatar || '');

    const lang = detectLanguage(text, raw.lang || raw.language);
    const langMeta = LANG_META[lang] || LANG_META.en;
    const textZhRaw = String(raw.textZh || raw.translatedText || raw.zhText || raw.translation || '').trim();
    const stripTagsNorm = (s) => String(s || '').replace(/#\s*[^\s#]+/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    const zhBodyStripped = stripTagsNorm(textZhRaw);
    const origBodyStripped = stripTagsNorm(text);
    const zhHanCount = (zhBodyStripped.match(/[\u4e00-\u9fff]/g) || []).length;
    const zhLatinCount = (zhBodyStripped.match(/[a-z]/g) || []).length;
    const looksUntranslatedForeign =
      lang !== 'zh' &&
      textZhRaw &&
      ((zhBodyStripped && zhBodyStripped === origBodyStripped) || (zhLatinCount >= 24 && zhHanCount < 4));
    const textZh = (textZhRaw && !looksUntranslatedForeign)
      ? normalizeTaiwanChinese(textZhRaw)
      : (isLikelyTraditionalChinese(text) ? normalizeTaiwanChinese(text) : '');

    const rawImages = Array.isArray(raw.images) ? raw.images
      : (Array.isArray(raw.media) ? raw.media : (raw.image ? [raw.image] : (raw.thumbnail ? [raw.thumbnail] : [])));
    const images = [];
    for (let i = 0; i < rawImages.length; i++) {
      const item = rawImages[i];
      if (typeof item === 'string') {
        const u = sanitizeHttpUrl(item);
        if (u) images.push({ url: u, thumb: u, alt: '' });
      } else if (item && typeof item === 'object') {
        const u = sanitizeHttpUrl(item.full || item.fullsize || item.fullUrl || item.url || item.src || item.thumb || item.thumbUrl);
        const th = sanitizeHttpUrl(item.thumb || item.thumbUrl || item.preview || item.url || item.full || item.fullsize) || u;
        if (u) images.push({ url: u, thumb: th, alt: String(item.alt || '').trim() });
      }
    }

    // 偵測景點（同時整合後端標記與前端關鍵字比對）
    const spotMap = new Map();
    const backendSpots = Array.isArray(raw.spots) ? raw.spots
      : (Array.isArray(raw.spotIds) ? raw.spotIds : (raw.spotId ? [raw.spotId] : []));
    for (let i = 0; i < backendSpots.length; i++) {
      const bs = backendSpots[i];
      const sid = typeof bs === 'string' ? bs : (bs && bs.id);
      if (sid && SPOTS_BY_ID.has(sid)) {
        spotMap.set(sid, SPOTS_BY_ID.get(sid));
      } else if (bs && typeof bs === 'object' && bs.name) {
        const matched = TAIWAN_SPOTS_CATALOG.find((c) => c.name.includes(bs.name) || bs.name.includes(c.name) || (c.en && bs.en && c.en.toLowerCase() === bs.en.toLowerCase()));
        if (matched) spotMap.set(matched.id, matched);
      }
    }
    const detected = detectSpotsInText(`${text} ${textZh} ${(Array.isArray(raw.tags) ? raw.tags.join(' ') : '')}`);
    for (let i = 0; i < detected.length; i++) {
      spotMap.set(detected[i].id, detected[i]);
    }
    const spots = Array.from(spotMap.values());

    const createdAt = raw.createdAt || raw.publishedAt || raw.date || raw.timestamp || '';
    const tsMs = createdAt ? Date.parse(createdAt) : Date.now();
    const safeTs = Number.isFinite(tsMs) ? tsMs : Date.now();
    const url = sanitizeHttpUrl(raw.url || raw.permalink || raw.link || '');

    const metricsObj = raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : {};
    const likes = Number(metricsObj.likes ?? raw.likeCount ?? raw.likes ?? raw.score ?? 0) || 0;
    const reposts = Number(metricsObj.reposts ?? raw.repostCount ?? raw.reposts ?? raw.reblogs ?? 0) || 0;
    const replies = Number(metricsObj.replies ?? raw.replyCount ?? raw.replies ?? raw.comments ?? 0) || 0;

    const trackable = Boolean(
      rawAuthor.trackable !== undefined ? rawAuthor.trackable :
      ((platform === 'bluesky' && (authorId || authorHandle)) ||
       (platform === 'mastodon' && (authorId || authorHandle) && instance) ||
       (platform === 'flickr' && authorId))
    );

    const ageHours = Math.max(0.5, (Date.now() - safeTs) / 3600000);
    const recencyBoost = Math.max(0, 32 - Math.min(32, ageHours * 0.6));
    const heatScore = Math.round(
      (Number(raw.heatScore) || 0) ||
      (recencyBoost + Math.min(45, likes * 0.9 + reposts * 1.6 + replies * 1.2) + (images.length > 0 ? 12 : 0) + spots.length * 6)
    );

    return {
      id: String(raw.id || raw.uri || url || `${platform}_${authorHandle}_${safeTs}_${text.slice(0, 16)}`),
      platform,
      platformLabel: pMeta.label,
      platformIcon: pMeta.icon,
      platformCss: pMeta.css,
      instance,
      author: {
        id: authorId,
        did: String(rawAuthor.did || (platform === 'bluesky' && authorId.startsWith('did:') ? authorId : '')),
        handle: authorHandle,
        name: authorName,
        avatar,
        profileUrl: profileUrl || (platform === 'bluesky' && authorHandle ? `https://bsky.app/profile/${encodeURIComponent(authorHandle)}` : ''),
        instance,
        trackable
      },
      text,
      textZh,
      lang,
      langGroup: langMeta.group,
      flag: langMeta.flag,
      langLabel: langMeta.label,
      createdAt: new Date(safeTs).toISOString(),
      timestampMs: safeTs,
      url,
      images: images.slice(0, 4),
      spots,
      metrics: { likes, reposts, replies },
      tags: Array.isArray(raw.tags) ? raw.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 6) : [],
      heatScore
    };
  }

  function parseBlueskyPostItem(item) {
    if (!item || !item.record) return null;
    const rec = item.record;
    const author = item.author || {};
    const uriParts = String(item.uri || '').split('/');
    const rkey = uriParts[uriParts.length - 1] || '';
    const postUrl = author.handle && rkey
      ? `https://bsky.app/profile/${encodeURIComponent(author.handle)}/post/${encodeURIComponent(rkey)}`
      : '';
    const images = [];
    const embed = item.embed || {};
    const imgArr = Array.isArray(embed.images) ? embed.images
      : (embed.media && Array.isArray(embed.media.images) ? embed.media.images : []);
    for (let i = 0; i < imgArr.length; i++) {
      const im = imgArr[i];
      if (im && (im.fullsize || im.thumb)) {
        images.push({ url: im.fullsize || im.thumb, thumb: im.thumb || im.fullsize, alt: im.alt || '' });
      }
    }
    return normalizePost({
      id: item.uri || item.cid,
      platform: 'bluesky',
      author: {
        id: author.did || author.handle,
        did: author.did || '',
        handle: author.handle || '',
        displayName: author.displayName || author.handle || 'Bluesky 旅人',
        avatar: author.avatar || '',
        profileUrl: author.handle ? `https://bsky.app/profile/${encodeURIComponent(author.handle)}` : '',
        trackable: true
      },
      text: rec.text || '',
      lang: Array.isArray(rec.langs) && rec.langs[0] ? rec.langs[0] : '',
      createdAt: rec.createdAt || item.indexedAt,
      url: postUrl,
      images,
      metrics: {
        likes: item.likeCount || 0,
        reposts: item.repostCount || 0,
        replies: item.replyCount || 0
      }
    });
  }

  // 原生支援 CORS 的 Bluesky 即時台灣旅遊貼文補充器（三端皆可用！）
  async function fetchBlueskyLivePosts() {
    const queries = [
      'Taiwan travel',
      '台北 旅行',
      '대만 여행',
      'Taipei night market OR Jiufen OR Ximending'
    ];
    const posts = [];
    const results = await Promise.allSettled(
      queries.map(async (q) => {
        const url = `https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=${encodeURIComponent(q)}&sort=latest&limit=14`;
        const resp = await fetchWithTimeout(url, { method: 'GET' }, 9000);
        if (!resp.ok) return [];
        const data = await resp.json();
        return Array.isArray(data.posts) ? data.posts : [];
      })
    );
    for (let i = 0; i < results.length; i++) {
      if (results[i].status === 'fulfilled') {
        const arr = results[i].value;
        for (let j = 0; j < arr.length; j++) {
          const p = parseBlueskyPostItem(arr[j]);
          if (p) posts.push(p);
        }
      }
    }
    return posts;
  }

  // Android OkHttp 通道直連 Mastodon 即時台灣貼文補充器
  async function fetchMastodonLivePosts() {
    const targets = [
      { instance: 'mastodon.social', tag: 'Taiwan', limit: 16 },
      { instance: 'mastodon.social', tag: 'Taipei', limit: 12 },
      { instance: 'fedibird.com', tag: '台湾旅行', limit: 14 }
    ];
    const posts = [];
    const results = await Promise.allSettled(
      targets.map(async (t) => {
        const url = `https://${t.instance}/api/v1/timelines/tag/${encodeURIComponent(t.tag)}?limit=${t.limit}`;
        const resp = await fetchWithTimeout(url, { method: 'GET' }, 9000);
        if (!resp.ok) return [];
        const arr = await resp.json();
        return Array.isArray(arr) ? arr.map((st) => ({ st, instance: t.instance })) : [];
      })
    );
    for (let i = 0; i < results.length; i++) {
      if (results[i].status !== 'fulfilled') continue;
      const items = results[i].value;
      for (let j = 0; j < items.length; j++) {
        const { st, instance } = items[j];
        if (!st || st.reblog) continue;
        const acc = st.account || {};
        const images = (Array.isArray(st.media_attachments) ? st.media_attachments : [])
          .filter((m) => m && m.type === 'image' && (m.url || m.preview_url))
          .map((m) => ({ url: m.url || m.preview_url, thumb: m.preview_url || m.url, alt: m.description || '' }));
        const p = normalizePost({
          id: `${instance}_${st.id}`,
          platform: 'mastodon',
          instance,
          author: {
            id: acc.id || '',
            handle: acc.acct || acc.username || '',
            displayName: acc.display_name || acc.username || 'Mastodon 旅人',
            avatar: acc.avatar_static || acc.avatar || '',
            profileUrl: acc.url || '',
            instance,
            trackable: Boolean(acc.id)
          },
          text: st.content || '',
          lang: st.language || '',
          createdAt: st.created_at,
          url: st.url || st.uri || '',
          images,
          metrics: {
            likes: st.favourites_count || 0,
            reposts: st.reblogs_count || 0,
            replies: st.replies_count || 0
          }
        });
        if (p) posts.push(p);
      }
    }
    return posts;
  }

  function mergeAndDedupePosts(lists) {
    const map = new Map();
    for (let i = 0; i < lists.length; i++) {
      const arr = lists[i];
      if (!Array.isArray(arr)) continue;
      for (let j = 0; j < arr.length; j++) {
        const p = arr[j];
        if (!p) continue;
        const dedupeKey = p.url || `${p.platform}:${p.id}`;
        if (!map.has(dedupeKey)) {
          map.set(dedupeKey, p);
        } else {
          // 保留較完整的版本（例如已附翻譯或圖片者）
          const prev = map.get(dedupeKey);
          if (!prev.textZh && p.textZh) prev.textZh = p.textZh;
          if (prev.images.length === 0 && p.images.length > 0) prev.images = p.images;
          if (p.spots.length > prev.spots.length) prev.spots = p.spots;
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => b.timestampMs - a.timestampMs);
  }

  /* --------------------------------------------------------------------------
   * 九、與站內 4K 實況鏡頭庫 (window.CAMERAS_DATA) 自動比對引擎
   * -------------------------------------------------------------------------- */
  function getAllStationCameras() {
    if (global.monitorApp && typeof global.monitorApp.getAllUniqueCameras === 'function') {
      try {
        const arr = global.monitorApp.getAllUniqueCameras();
        if (Array.isArray(arr) && arr.length > 0) return arr;
      } catch (_) {}
    }
    const camsByCenter = global.CAMERAS_DATA && global.CAMERAS_DATA.cameras;
    if (!camsByCenter || typeof camsByCenter !== 'object') return [];
    const seen = new Map();
    Object.values(camsByCenter).forEach((list) => {
      if (!Array.isArray(list)) return;
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (c && c.id && !seen.has(c.id)) seen.set(c.id, c);
      }
    });
    return Array.from(seen.values());
  }

  function findMatchingCamerasForSpot(spot, limit) {
    const maxCount = limit || 4;
    if (!spot) return [];
    const allCams = getAllStationCameras();
    if (allCams.length === 0) return [];
    const keywords = (Array.isArray(spot.camKeywords) ? spot.camKeywords : [spot.name]).map((k) => String(k).toLowerCase());
    const scored = [];

    for (let i = 0; i < allCams.length; i++) {
      const cam = allCams[i];
      const lat = Number(cam.lat);
      const lon = Number(cam.lon ?? cam.lng);
      const nameLower = `${cam.name || ''} ${cam.location || ''} ${cam.district || ''} ${cam.description || ''}`.toLowerCase();

      // 濾除非台灣遠距海外鏡頭 (台灣大約在 lat 21.5~26.5, lon 118~122.5)
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        if (lat < 21.3 || lat > 26.8 || lon < 117.8 || lon > 122.6) continue;
      }

      let kwScore = 0;
      for (let j = 0; j < keywords.length; j++) {
        if (keywords[j] && nameLower.includes(keywords[j])) {
          kwScore += (j === 0 ? 120 : 75);
        }
      }
      const distKm = (Number.isFinite(lat) && Number.isFinite(lon))
        ? haversineKm(spot.lat, spot.lon, lat, lon)
        : 999;

      if (kwScore > 0 || distKm <= 15) {
        const is4K = /4k|youtube|實況/i.test(`${cam.name || ''} ${cam.badge || ''} ${cam.resolution || ''}`) ? 18 : 0;
        const distScore = distKm <= 15 ? Math.max(0, 60 - distKm * 3.5) : 0;
        scored.push({
          cam,
          distKm: Number.isFinite(distKm) && distKm < 500 ? distKm : null,
          score: kwScore + distScore + is4K
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, maxCount);
  }

  function openStationCameraModal(camId) {
    if (!camId) return;
    triggerHapticFeedback();
    if (global.monitorApp && typeof global.monitorApp.openModalView === 'function') {
      global.monitorApp.openModalView(camId);
    } else if (global.monitorApp && typeof global.monitorApp.openFullscreen === 'function') {
      global.monitorApp.openFullscreen(camId);
    } else {
      showToastMsg('站內實況視訊播放器尚未就緒，請稍候再試', 'warning');
    }
  }

  /* --------------------------------------------------------------------------
   * 十、作者世界動向前端直連解析器 (Bluesky / Mastodon / Flickr)
   * -------------------------------------------------------------------------- */
  function loadJsonp(url, callbackParamName, timeoutMs) {
    return new Promise((resolve, reject) => {
      const cbName = '__fp_jsonp_' + Date.now() + '_' + Math.floor(Math.random() * 100000);
      const script = document.createElement('script');
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        try { delete global[cbName]; } catch (_) { global[cbName] = undefined; }
        if (script.parentNode) script.parentNode.removeChild(script);
        clearTimeout(timer);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('JSONP timeout'));
      }, timeoutMs || 9000);
      global[cbName] = (data) => {
        cleanup();
        resolve(data);
      };
      script.onerror = () => {
        cleanup();
        reject(new Error('JSONP failed'));
      };
      const sep = url.includes('?') ? '&' : '?';
      script.src = `${url}${sep}${callbackParamName}=${cbName}`;
      document.head.appendChild(script);
    });
  }

  function buildFootprintFromPosts(authorInfo, rawPosts, seedPost) {
    const items = [];
    const seen = new Set();
    const combined = Array.isArray(rawPosts) ? rawPosts.slice() : [];
    if (seedPost) combined.push(seedPost);

    for (let i = 0; i < combined.length; i++) {
      const p = combined[i];
      if (!p || !p.text) continue;
      const k = p.url || `${p.timestampMs}_${p.text.slice(0, 24)}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const place = detectWorldPlaceInText(`${p.text} ${p.textZh || ''} ${(p.tags || []).join(' ')}`);
      items.push({
        id: p.id || k,
        text: p.text,
        textZh: p.textZh || '',
        lang: p.lang || detectLanguage(p.text),
        timestampMs: p.timestampMs || Date.now(),
        createdAt: p.createdAt || new Date(p.timestampMs || Date.now()).toISOString(),
        url: p.url || '',
        images: Array.isArray(p.images) ? p.images : [],
        place
      });
    }

    // 依時間從舊到新排序以構成真實旅程時間軸
    items.sort((a, b) => a.timestampMs - b.timestampMs);

    const located = items.filter((it) => it.place);
    const twIndices = [];
    for (let i = 0; i < located.length; i++) {
      if (located[i].place.isTaiwan) twIndices.push(i);
    }
    const firstTw = twIndices.length > 0 ? twIndices[0] : -1;
    const lastTw = twIndices.length > 0 ? twIndices[twIndices.length - 1] : -1;

    const stops = located.map((it, idx) => {
      let phase = 'before';
      if (it.place.isTaiwan) {
        phase = 'taiwan';
      } else if (firstTw !== -1 && idx > lastTw) {
        phase = 'after';
      } else if (firstTw === -1) {
        phase = 'before';
      } else if (idx > firstTw && idx < lastTw) {
        phase = 'taiwan';
      }
      return {
        idx,
        phase,
        placeName: it.place.name,
        country: it.place.country,
        cc: it.place.cc,
        flag: it.place.flag,
        lat: it.place.lat,
        lon: it.place.lon,
        isTaiwan: it.place.isTaiwan,
        spotId: it.place.spotId || null,
        text: it.text,
        textZh: it.textZh,
        lang: it.lang,
        timestampMs: it.timestampMs,
        createdAt: it.createdAt,
        url: it.url,
        images: it.images
      };
    });

    const countryMap = new Map();
    for (let i = 0; i < stops.length; i++) {
      const st = stops[i];
      if (!countryMap.has(st.country)) {
        countryMap.set(st.country, { country: st.country, flag: st.flag, cc: st.cc, count: 0 });
      }
      countryMap.get(st.country).count++;
    }

    const beforeCount = stops.filter((s) => s.phase === 'before').length;
    const taiwanCount = stops.filter((s) => s.phase === 'taiwan').length;
    const afterCount = stops.filter((s) => s.phase === 'after').length;

    return {
      author: authorInfo,
      countriesVisited: Array.from(countryMap.values()),
      phaseCounts: { before: beforeCount, taiwan: taiwanCount, after: afterCount },
      stops,
      allPosts: items.slice().reverse() // 最新在前供完整貼文瀏覽
    };
  }

  async function fetchAuthorFootprint(author, seedPost) {
    const platform = (seedPost && seedPost.platform) || author.platform || 'bluesky';
    const actorId = author.did || author.id || author.handle || '';
    const instance = author.instance || (seedPost && seedPost.instance) || 'mastodon.social';

    // 1. 本機 Node 模式優先呼叫後端整合 API
    if (isLocalNode) {
      try {
        const qs = new URLSearchParams({
          platform,
          id: actorId,
          instance,
          handle: author.handle || ''
        });
        const resp = await fetchWithTimeout(`/api/foreign-pulse/author?${qs.toString()}`, { method: 'GET' }, 12000);
        if (resp.ok) {
          const data = await resp.json();
          if (data && (Array.isArray(data.stops) || Array.isArray(data.timeline) || Array.isArray(data.posts))) {
            return normalizeBackendFootprint(data, author, seedPost);
          }
        }
      } catch (_) {}
    }

    // 2. 前端直連解析器 (GitHub Pages / Android OkHttp / 本機降級)
    const authorInfo = Object.assign({ bio: '', followersCount: null, platform }, author);
    const fetchedPosts = [];

    if (platform === 'bluesky' && actorId) {
      const [profileRes, feedRes] = await Promise.allSettled([
        fetchWithTimeout(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(actorId)}`, { method: 'GET' }, 9000),
        fetchWithTimeout(`https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(actorId)}&limit=45&filter=posts_no_replies`, { method: 'GET' }, 11000)
      ]);
      if (profileRes.status === 'fulfilled' && profileRes.value.ok) {
        try {
          const prof = await profileRes.value.json();
          authorInfo.name = prof.displayName || authorInfo.name;
          authorInfo.handle = prof.handle || authorInfo.handle;
          authorInfo.avatar = sanitizeHttpUrl(prof.avatar) || authorInfo.avatar;
          authorInfo.bio = String(prof.description || '').trim();
          authorInfo.followersCount = Number(prof.followersCount) || null;
        } catch (_) {}
      }
      if (feedRes.status === 'fulfilled' && feedRes.value.ok) {
        try {
          const fd = await feedRes.value.json();
          const arr = Array.isArray(fd.feed) ? fd.feed : [];
          for (let i = 0; i < arr.length; i++) {
            const parsed = parseBlueskyPostItem(arr[i].post);
            if (parsed) fetchedPosts.push(parsed);
          }
        } catch (_) {}
      }
    } else if (platform === 'mastodon' && instance) {
      try {
        let mId = author.id;
        if (!/^\d+$/.test(String(mId || '')) && author.handle) {
          const lookupResp = await fetchWithTimeout(`https://${encodeURIComponent(instance)}/api/v1/accounts/lookup?acct=${encodeURIComponent(author.handle)}`, { method: 'GET' }, 8000);
          if (lookupResp.ok) {
            const acc = await lookupResp.json();
            if (acc && acc.id) {
              mId = acc.id;
              authorInfo.bio = stripHtmlToText(acc.note || '');
              authorInfo.followersCount = Number(acc.followers_count) || null;
            }
          }
        }
        if (mId) {
          const stResp = await fetchWithTimeout(`https://${encodeURIComponent(instance)}/api/v1/accounts/${encodeURIComponent(mId)}/statuses?limit=40&exclude_replies=true`, { method: 'GET' }, 10000);
          if (stResp.ok) {
            const arr = await stResp.json();
            if (Array.isArray(arr)) {
              for (let i = 0; i < arr.length; i++) {
                const st = arr[i];
                if (!st || st.reblog) continue;
                const imgs = (Array.isArray(st.media_attachments) ? st.media_attachments : [])
                  .filter((m) => m && m.type === 'image')
                  .map((m) => ({ url: sanitizeHttpUrl(m.url || m.preview_url), thumb: sanitizeHttpUrl(m.preview_url || m.url), alt: m.description || '' }))
                  .filter((m) => m.url);
                const norm = normalizePost({
                  id: st.id,
                  platform: 'mastodon',
                  instance,
                  author: authorInfo,
                  text: st.content || '',
                  lang: st.language || '',
                  createdAt: st.created_at,
                  url: st.url || '',
                  images: imgs
                });
                if (norm) fetchedPosts.push(norm);
              }
            }
          }
        }
      } catch (_) {}
    } else if (platform === 'flickr' && actorId) {
      try {
        let flickrData = null;
        if (isAndroidApp) {
          const resp = await fetchWithTimeout(`https://www.flickr.com/services/feeds/photos_public.gne?format=json&nojsoncallback=1&id=${encodeURIComponent(actorId)}`, { method: 'GET' }, 9000);
          if (resp.ok) flickrData = await resp.json();
        } else {
          flickrData = await loadJsonp(`https://www.flickr.com/services/feeds/photos_public.gne?format=json&id=${encodeURIComponent(actorId)}`, 'jsoncallback', 9000);
        }
        if (flickrData && Array.isArray(flickrData.items)) {
          for (let i = 0; i < flickrData.items.length; i++) {
            const it = flickrData.items[i];
            const mediaUrl = sanitizeHttpUrl(it.media && it.media.m ? it.media.m.replace('_m.', '_b.') : '');
            const thumbUrl = sanitizeHttpUrl(it.media && it.media.m);
            const norm = normalizePost({
              id: it.link,
              platform: 'flickr',
              author: authorInfo,
              text: `${it.title || ''} ${it.tags || ''}`.trim(),
              createdAt: it.published || it.date_taken,
              url: it.link || '',
              images: mediaUrl ? [{ url: mediaUrl, thumb: thumbUrl || mediaUrl, alt: it.title || '' }] : [],
              tags: String(it.tags || '').split(/\s+/).filter(Boolean)
            });
            if (norm) fetchedPosts.push(norm);
          }
        }
      } catch (_) {}
    }

    return buildFootprintFromPosts(authorInfo, fetchedPosts, seedPost);
  }

  function normalizeBackendFootprint(data, fallbackAuthor, seedPost) {
    const rawStops = Array.isArray(data.stops) ? data.stops
      : (Array.isArray(data.timeline) ? data.timeline : []);
    const rawPosts = Array.isArray(data.recentPosts) ? data.recentPosts
      : (Array.isArray(data.allPosts) ? data.allPosts : (Array.isArray(data.posts) ? data.posts : []));
    const authorInfo = Object.assign({}, fallbackAuthor, data.author || {});

    if (rawStops.length === 0 && rawPosts.length > 0) {
      const normalizedPosts = rawPosts.map(normalizePost).filter(Boolean);
      return buildFootprintFromPosts(authorInfo, normalizedPosts, seedPost);
    }

    const mapPhase = (st) => {
      const rawStage = String(st.stage || st.phase || '').toLowerCase();
      if (rawStage === 'in_taiwan' || rawStage === 'taiwan' || st.countryCode === 'TW') return 'taiwan';
      if (rawStage === 'post_taiwan' || rawStage === 'after') return 'after';
      return 'before';
    };

    const stops = rawStops.map((st, idx) => {
      const phase = mapPhase(st);
      const evArr = Array.isArray(st.evidencePosts) ? st.evidencePosts : [];
      const firstEv = evArr[0] || {};
      const imgsRaw = Array.isArray(st.images) ? st.images : (Array.isArray(st.samplePhotos) ? st.samplePhotos : []);
      const imgs = imgsRaw
        .map((im) => typeof im === 'string'
          ? { url: sanitizeHttpUrl(im), thumb: sanitizeHttpUrl(im), alt: '' }
          : { url: sanitizeHttpUrl(im.full || im.url || im.thumb), thumb: sanitizeHttpUrl(im.thumb || im.url || im.full), alt: im.alt || '' })
        .filter((x) => x.url);
      const rawText = stripHtmlToText(st.text || st.excerpt || firstEv.text || '');
      return {
        idx,
        phase,
        placeName: String(st.placeName || st.place || st.name || '未知地點'),
        country: String(st.countryName || st.country || (phase === 'taiwan' ? '台灣' : '海外')),
        cc: String(st.countryCode || st.cc || ''),
        flag: String(st.flag || (phase === 'taiwan' ? '🇹🇼' : '🌍')),
        lat: Number(st.lat),
        lon: Number(st.lon ?? st.lng),
        isTaiwan: Boolean(st.isTaiwan || phase === 'taiwan' || st.countryCode === 'TW'),
        spotId: st.spotId || null,
        text: rawText,
        textZh: st.textZh ? normalizeTaiwanChinese(st.textZh) : '',
        lang: st.lang || detectLanguage(rawText),
        timestampMs: Date.parse(st.startAt || st.createdAt || st.date || firstEv.createdAt || '') || Date.now(),
        createdAt: st.startAt || st.createdAt || st.date || firstEv.createdAt || '',
        url: sanitizeHttpUrl(st.url || firstEv.url || ''),
        images: imgs
      };
    }).filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lon));

    const countriesVisited = Array.isArray(data.countriesVisited) && data.countriesVisited.length > 0
      ? data.countriesVisited.map((c) => typeof c === 'string'
          ? { country: c, flag: '🌍', count: 1 }
          : { country: c.countryName || c.country || c.name || '未知', flag: c.flag || '🌍', cc: c.countryCode || c.cc || '', count: Number(c.postCount || c.stopCount || c.count || 1) })
      : Array.from(stops.reduce((acc, s) => {
          if (!acc.has(s.country)) acc.set(s.country, { country: s.country, flag: s.flag, count: 0 });
          acc.get(s.country).count++;
          return acc;
        }, new Map()).values());

    const allPosts = rawPosts.map((rp) => {
      const n = normalizePost(rp);
      if (n && Array.isArray(rp.locations) && rp.locations[0]) {
        n.place = { flag: rp.locations[0].flag || '🌍', name: rp.locations[0].name || '' };
      }
      return n;
    }).filter(Boolean);

    const sc = data.stageCounts && typeof data.stageCounts === 'object' ? data.stageCounts : null;
    return {
      author: authorInfo,
      disclaimer: String(data.disclaimer || '').trim(),
      countriesVisited,
      phaseCounts: {
        before: sc ? (Number(sc.pre_taiwan) || 0) : stops.filter((s) => s.phase === 'before').length,
        taiwan: sc ? (Number(sc.in_taiwan) || 0) : stops.filter((s) => s.phase === 'taiwan').length,
        after: sc ? (Number(sc.post_taiwan) || 0) : stops.filter((s) => s.phase === 'after').length
      },
      stops,
      allPosts: allPosts.length > 0 ? allPosts : stops
    };
  }

  /* --------------------------------------------------------------------------
   * 十一、景點深度資訊：Open-Meteo 天氣 / Wikimedia + Wikivoyage / Google Places BYOK / oEmbed
   * -------------------------------------------------------------------------- */
  function describeWmoWeather(code) {
    const c = Number(code);
    if (c === 0) return { icon: '☀️', label: '晴朗無雲' };
    if (c <= 3) return { icon: '⛅', label: '多雲時晴' };
    if (c === 45 || c === 48) return { icon: '🌫️', label: '起霧' };
    if (c >= 51 && c <= 67) return { icon: '🌧️', label: '降雨' };
    if (c >= 80 && c <= 82) return { icon: '🌦️', label: '陣雨' };
    if (c >= 95) return { icon: '⛈️', label: '雷雨' };
    return { icon: '🌤️', label: '舒適天候' };
  }

  async function fetchSpotWeather(spot) {
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${spot.lat}&longitude=${spot.lon}&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m&hourly=precipitation_probability&forecast_days=1&timezone=Asia%2FTaipei`;
      const resp = await fetchWithTimeout(url, { method: 'GET' }, 8000);
      if (!resp.ok) return null;
      const d = await resp.json();
      if (!d || !d.current) return null;
      const wmo = describeWmoWeather(d.current.weather_code);
      const rainArr = d.hourly && Array.isArray(d.hourly.precipitation_probability) ? d.hourly.precipitation_probability : [];
      const maxRain = rainArr.length > 0 ? Math.max(...rainArr.slice(0, 12).map((n) => Number(n) || 0)) : null;
      return {
        temp: Math.round(d.current.temperature_2m * 10) / 10,
        feels: Math.round(d.current.apparent_temperature * 10) / 10,
        humidity: Math.round(d.current.relative_humidity_2m),
        wind: Math.round(d.current.wind_speed_10m),
        rainProb: maxRain,
        icon: wmo.icon,
        label: wmo.label
      };
    } catch (_) {
      return null;
    }
  }

  async function fetchSpotWikimediaAndGuide(spot) {
    // 1. 本機 Node 優先走後端端點 (完全對齊 /api/foreign-pulse/spot-media 參數與回傳)
    if (isLocalNode) {
      try {
        const qs = new URLSearchParams({
          spot: spot.id,
          name: spot.name,
          enName: spot.en,
          lat: String(spot.lat),
          lon: String(spot.lon)
        });
        const resp = await fetchWithTimeout(`/api/foreign-pulse/spot-media?${qs.toString()}`, { method: 'GET' }, 9500);
        if (resp.ok) {
          const data = await resp.json();
          const wv = data && data.wikivoyage && typeof data.wikivoyage === 'object' ? data.wikivoyage : null;
          if (data && (Array.isArray(data.photos) || wv || data.guideText)) {
            return {
              photos: (data.photos || []).map((p) => ({
                url: sanitizeHttpUrl(p.fullUrl || p.url || p.thumbUrl || p.thumb),
                thumb: sanitizeHttpUrl(p.thumbUrl || p.thumb || p.fullUrl || p.url),
                title: String(p.title || spot.name),
                author: String(p.author || ''),
                license: String(p.license || '')
              })).filter((p) => p.url),
              guideTitle: String((wv && wv.title) || data.guideTitle || spot.en),
              guideText: String((wv && wv.extract) || data.guideText || '').trim(),
              guideUrl: sanitizeHttpUrl((wv && wv.url) || data.guideUrl || ''),
              taoyuanOpenData: data.taoyuanOpenData || null
            };
          }
        }
      } catch (_) {}
    }

    // 2. 前端直連原生支援 CORS 的 Wikimedia Commons Geosearch & Wikivoyage
    const photos = [];
    let guideText = '';
    let guideTitle = spot.en;
    let guideUrl = '';

    const [commonsRes, voyageRes] = await Promise.allSettled([
      fetchWithTimeout(
        `https://commons.wikimedia.org/w/api.php?action=query&generator=geosearch&ggscoord=${spot.lat}|${spot.lon}&ggsradius=2500&ggslimit=12&ggsnamespace=6&prop=imageinfo&iiprop=url|mime&iiurlwidth=640&format=json&origin=*`,
        { method: 'GET' },
        9000
      ),
      fetchWithTimeout(
        `https://en.wikivoyage.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(spot.en + ' Taiwan')}&gsrlimit=1&prop=extracts|info&exintro=1&explaintext=1&inprop=url&format=json&origin=*`,
        { method: 'GET' },
        9000
      )
    ]);

    if (commonsRes.status === 'fulfilled' && commonsRes.value.ok) {
      try {
        const cd = await commonsRes.value.json();
        const pages = cd && cd.query && cd.query.pages ? Object.values(cd.query.pages) : [];
        for (let i = 0; i < pages.length; i++) {
          const ii = pages[i].imageinfo && pages[i].imageinfo[0];
          if (!ii || !/^image\/(jpeg|png|webp)/i.test(ii.mime || '')) continue;
          const full = sanitizeHttpUrl(ii.url);
          const thumb = sanitizeHttpUrl(ii.thumburl || ii.url);
          if (full) {
            photos.push({
              url: full,
              thumb,
              title: String(pages[i].title || '').replace(/^File:/i, '').replace(/\.[^.]+$/, '')
            });
          }
          if (photos.length >= 8) break;
        }
      } catch (_) {}
    }

    if (voyageRes.status === 'fulfilled' && voyageRes.value.ok) {
      try {
        const vd = await voyageRes.value.json();
        const pages = vd && vd.query && vd.query.pages ? Object.values(vd.query.pages) : [];
        if (pages.length > 0 && pages[0].extract) {
          guideTitle = String(pages[0].title || spot.en);
          guideText = String(pages[0].extract).trim().slice(0, 750);
          guideUrl = sanitizeHttpUrl(pages[0].fullurl || `https://en.wikivoyage.org/wiki/${encodeURIComponent(guideTitle.replace(/\s+/g, '_'))}`);
        }
      } catch (_) {}
    }

    return { photos, guideTitle, guideText, guideUrl };
  }

  async function fetchSpotGoogleReviews(spot, apiKey) {
    if (!apiKey) return { needsKey: true };
    // 本機 Node 優先走 POST /api/foreign-pulse/google-reviews（防止 API Key 進入網址日誌）
    if (isLocalNode) {
      try {
        const resp = await fetchWithTimeout('/api/foreign-pulse/google-reviews', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Google-Places-Key': apiKey
          },
          body: JSON.stringify({
            spotId: spot.id,
            query: spot.googleQuery || `${spot.en} ${spot.name} Taiwan`,
            apiKey,
            languageCode: 'zh-TW'
          })
        }, 12000);
        if (resp.ok) {
          const data = await resp.json();
          if (data && (data.rating || Array.isArray(data.reviews))) {
            return {
              displayName: data.name || spot.name,
              address: data.address || '',
              openNow: typeof data.openNow === 'boolean' ? data.openNow : null,
              rating: Number(data.rating) || null,
              userRatingCount: Number(data.userRatingCount) || 0,
              mapsUrl: sanitizeHttpUrl(data.googleMapsUri || data.mapsUrl || ''),
              photos: Array.isArray(data.photos) ? data.photos.map((ph) => sanitizeHttpUrl(ph.photoUri || ph.url || '')).filter(Boolean) : [],
              reviews: (Array.isArray(data.reviews) ? data.reviews : []).map((r) => ({
                author: r.authorName || r.author || 'Google 評論者',
                rating: Number(r.rating) || 0,
                relativeTime: r.relativeTime || '',
                text: r.originalText || r.text || '',
                textZh: (r.text && r.originalText && r.text !== r.originalText) ? normalizeTaiwanChinese(r.text) : '',
                lang: r.originalLang || r.lang || 'auto'
              }))
            };
          }
        }
      } catch (_) {}
    }

    // 直連 Google Places API (New) (Web 原生支援 CORS；Android 在 MainActivity 白名單)
    try {
      const resp = await fetchWithTimeout('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': 'places.displayName,places.rating,places.userRatingCount,places.googleMapsUri,places.reviews'
        },
        body: JSON.stringify({
          textQuery: `${spot.en} ${spot.name} Taiwan`,
          maxResultCount: 1,
          locationBias: {
            circle: {
              center: { latitude: spot.lat, longitude: spot.lon },
              radius: 5000
            }
          }
        })
      }, 10000);
      if (!resp.ok) {
        const errTxt = await resp.text().catch(() => '');
        return { error: `Google Places 回應錯誤 (${resp.status})，請確認金鑰權限與 Places API (New) 已啟用。${errTxt.slice(0, 80)}` };
      }
      const data = await resp.json();
      const place = data && Array.isArray(data.places) ? data.places[0] : null;
      if (!place) return { error: '查無符合此景點的 Google 地圖商家資料' };
      const reviews = (Array.isArray(place.reviews) ? place.reviews : []).slice(0, 5).map((r) => ({
        author: (r.authorAttribution && r.authorAttribution.displayName) || 'Google 評論者',
        rating: Number(r.rating) || 0,
        relativeTime: r.relativePublishTimeDescription || '',
        text: (r.originalText && r.originalText.text) || (r.text && r.text.text) || '',
        lang: (r.originalText && r.originalText.languageCode) || 'auto'
      }));
      return {
        displayName: (place.displayName && place.displayName.text) || spot.name,
        rating: Number(place.rating) || null,
        userRatingCount: Number(place.userRatingCount) || 0,
        mapsUrl: sanitizeHttpUrl(place.googleMapsUri || ''),
        reviews
      };
    } catch (err) {
      return { error: `連線 Google Places API 失敗：${err && err.message ? err.message : '網路異常'}` };
    }
  }

  async function fetchTokenlessOembed(rawUrl) {
    const safeUrl = sanitizeHttpUrl(rawUrl);
    if (!safeUrl) return { error: '請輸入合法的 http:// 或 https:// 貼文網址' };
    let host = '';
    try { host = new URL(safeUrl).hostname.toLowerCase(); } catch (_) {}
    const allowed = ['instagram.com', 'threads.net', 'threads.com', 'facebook.com', 'fb.watch', 'tiktok.com', 'bsky.app', 'youtube.com', 'youtu.be'];
    const isOkHost = allowed.some((d) => host === d || host.endsWith('.' + d));
    if (!isOkHost) {
      return { error: '目前支援 Instagram、Threads、Facebook、TikTok、Bluesky 與 YouTube 公開貼文網址' };
    }

    // 1. 本機 Node 優先走 /api/foreign-pulse/oembed (同時相容駝峰與蛇形欄位)
    if (isLocalNode) {
      try {
        const resp = await fetchWithTimeout(`/api/foreign-pulse/oembed?url=${encodeURIComponent(safeUrl)}`, { method: 'GET' }, 10000);
        if (resp.ok) {
          const d = await resp.json();
          if (d && d.success) {
            const title = String(d.title || '').trim();
            const author = String(d.authorName || d.author_name || '').trim();
            const thumb = sanitizeHttpUrl(d.thumbnailUrl || d.thumbnail_url || '');
            const provider = String(d.providerName || d.provider_name || host);
            return {
              provider,
              title: title || (d.degraded ? String(d.reason || '此平台目前對免金鑰 oEmbed 有限制，請點擊下方按鈕直接開啟原貼文。') : ''),
              author,
              thumbnail: thumb,
              url: sanitizeHttpUrl(d.canonicalUrl || safeUrl) || safeUrl,
              limited: Boolean(d.degraded)
            };
          }
        }
      } catch (_) {}
    }

    // 2. TikTok 原生免金鑰 oEmbed
    if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
      try {
        const resp = await fetchWithTimeout(`https://www.tiktok.com/oembed?url=${encodeURIComponent(safeUrl)}`, { method: 'GET' }, 9000);
        if (resp.ok) {
          const d = await resp.json();
          return {
            provider: 'TikTok',
            title: String(d.title || '').trim(),
            author: String(d.author_name || '').trim(),
            thumbnail: sanitizeHttpUrl(d.thumbnail_url || ''),
            url: safeUrl
          };
        }
      } catch (_) {}
    }

    // 3. 免金鑰 noembed.com 公開中繼（支援多數公開頁面且具 CORS）
    try {
      const resp = await fetchWithTimeout(`https://noembed.com/embed?url=${encodeURIComponent(safeUrl)}`, { method: 'GET' }, 9000);
      if (resp.ok) {
        const d = await resp.json();
        if (d && !d.error && (d.title || d.author_name || d.thumbnail_url)) {
          return {
            provider: String(d.provider_name || host),
            title: String(d.title || '').trim(),
            author: String(d.author_name || '').trim(),
            thumbnail: sanitizeHttpUrl(d.thumbnail_url || ''),
            url: safeUrl
          };
        }
      }
    } catch (_) {}

    return {
      provider: host,
      title: '該平台目前針對免登入抓取實施嚴格防護（IG / Threads / FB 常見限制），但您仍可直接安全另開原貼文檢視。',
      author: host,
      thumbnail: '',
      url: safeUrl,
      limited: true
    };
  }

  /* --------------------------------------------------------------------------
   * 十二、核心前端互動應用程式 (ForeignPulseController)
   * -------------------------------------------------------------------------- */
  class ForeignPulseController {
    constructor() {
      this.mounted = false;
      this.active = false;
      this.loading = false;
      this.lastUpdatedAt = null;
      this.dataOriginLabel = '';
      this.loadError = '';

      this.posts = [];
      this.postsById = new Map();
      this.spotStatsMap = new Map();
      this.rankedSpots = [];
      this.flowCorridors = [];
      this.sourceStats = {};
      this.langDistribution = [];

      // 篩選與顯示狀態
      this.filters = {
        region: 'all',
        lang: 'all',
        platform: 'all',
        spotId: '',
        onlyPhotos: false,
        onlyTrackable: false,
        sort: 'latest', // 'latest' | 'hot'
        query: ''
      };
      this.displayMode = this._loadDisplayMode(); // 'bilingual' | 'zh' | 'orig'
      this.sideTab = 'hotspots'; // 'hotspots' | 'analytics'
      this.visibleLimit = PAGE_SIZE;

      // Leaflet 地圖狀態
      this.mainMap = null;
      this.mainTileLayer = null;
      this.hotspotLayer = null;
      this.corridorLayer = null;
      this.showHotspots = true;
      this.showCorridors = true;

      this.authorMap = null;
      this.authorTileLayer = null;
      this.authorOverlayLayer = null;
      this.authorMarkerByIdx = new Map();
      this.activeAuthorData = null;
      this.activeAuthorSubTab = 'timeline';

      // 照片燈箱狀態
      this.photoModalItems = [];
      this.photoModalIndex = 0;
      this.photoModalMeta = null;

      this._refreshTimer = null;
      this._themeObserver = null;
      this._lastModalTriggers = new Map();
      this._boundKeydown = this._onGlobalKeydown.bind(this);
      this._boundContainerClick = this._onContainerClick.bind(this);
      this._boundModalClick = this._onModalClick.bind(this);
      this._searchDebounce = null;
    }

    _loadDisplayMode() {
      try {
        const m = localStorage.getItem(STORAGE_KEYS.displayMode);
        if (m === 'bilingual' || m === 'zh' || m === 'orig') return m;
      } catch (_) {}
      return 'bilingual';
    }

    _getCurrentTheme() {
      return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    }

    _createTileLayer(L, _theme) {
      // 使用完全免費免金鑰之 OpenStreetMap 標準圖磚（並於 CSS 深色模式自動轉為 Obsidian 暗色視覺）
      return L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap contributors',
        maxZoom: 18
      });
    }

    /* ---------------- 掛載與卸載生命週期 ---------------- */
    mount() {
      const root = document.getElementById('foreignPulseSection');
      if (!root) return;
      this.active = true;

      if (!this.mounted) {
        this.mounted = true;
        this._renderSkeletonDom(root);
        this._ensureModalsDom();
        this._bindEvents(root);
        this._observeThemeChanges();
        this._initMainMap();
        this.loadFeed(false);
      } else {
        // 再次切回分頁：修復 Leaflet 尺寸並同步狀態
        requestAnimationFrame(() => {
          if (this.mainMap) {
            try { this.mainMap.invalidateSize(true); } catch (_) {}
          }
        });
        if (!this.lastUpdatedAt || (Date.now() - this.lastUpdatedAt > AUTO_REFRESH_MS)) {
          this.loadFeed(false);
        }
      }
      this._startAutoRefresh();
    }

    unmount() {
      this.active = false;
      this._stopAutoRefresh();
    }

    _startAutoRefresh() {
      this._stopAutoRefresh();
      this._refreshTimer = setInterval(() => {
        if (this.active && !document.hidden) {
          this.loadFeed(false);
        }
      }, AUTO_REFRESH_MS);
    }

    _stopAutoRefresh() {
      if (this._refreshTimer) {
        clearInterval(this._refreshTimer);
        this._refreshTimer = null;
      }
    }

    _observeThemeChanges() {
      if (this._themeObserver || typeof MutationObserver === 'undefined') return;
      this._themeObserver = new MutationObserver(() => {
        const theme = this._getCurrentTheme();
        if (this.mainMap && global.L) {
          if (this.mainTileLayer) this.mainMap.removeLayer(this.mainTileLayer);
          this.mainTileLayer = this._createTileLayer(global.L, theme).addTo(this.mainMap);
        }
        if (this.authorMap && global.L) {
          if (this.authorTileLayer) this.authorMap.removeLayer(this.authorTileLayer);
          this.authorTileLayer = this._createTileLayer(global.L, theme).addTo(this.authorMap);
        }
      });
      this._themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }

    /* ---------------- 渲染主骨架 DOM ---------------- */
    _renderSkeletonDom(root) {
      root.innerHTML = `
        <header class="fp-hero">
          <div class="fp-hero-top">
            <div class="fp-hero-title-group">
              <div class="fp-hero-eyebrow">
                <span class="fp-live-dot" id="fpHeroLiveDot"></span>
                <span>TAIWAN INBOUND TRAVELER TELEMETRY ‧ LIVE PULSE</span>
              </div>
              <h1 class="fp-hero-title">🇹🇼 台灣在地外國人動態 × 即時旅遊景點瀏覽器</h1>
              <p class="fp-hero-sub">即時匯聚全球外國旅人在台灣的公開社群貼文、現場實拍照片與跨縣市旅遊熱點，一鍵展開繁中翻譯、4K 實況鏡頭與旅人全球世界動向航跡。</p>
              <div class="fp-source-strip" id="fpSourceStrip">
                <span class="fp-source-pill"><span class="fp-live-dot"></span> 正在同步全球公開旅人動態...</span>
              </div>
            </div>

            <div class="fp-hero-actions">
              <button type="button" id="fpBtnRefresh" class="fp-btn fp-btn-primary fp-focusable" tabindex="0" data-fp-action="refresh">
                <span id="fpRefreshIcon">🔄</span> 即時更新
              </button>
              <button type="button" id="fpBtnByok" class="fp-btn fp-btn-warm fp-focusable" tabindex="0" data-fp-action="open-byok">
                🔑 進階串接 &amp; 社群預覽
              </button>
              <div class="fp-display-segmented" role="group" aria-label="貼文語言顯示模式">
                <button type="button" class="fp-seg-btn fp-focusable ${this.displayMode === 'bilingual' ? 'active' : ''}" tabindex="0" data-fp-action="set-display" data-mode="bilingual">🌐 雙語對照</button>
                <button type="button" class="fp-seg-btn fp-focusable ${this.displayMode === 'zh' ? 'active' : ''}" tabindex="0" data-fp-action="set-display" data-mode="zh">繁中翻譯</button>
                <button type="button" class="fp-seg-btn fp-focusable ${this.displayMode === 'orig' ? 'active' : ''}" tabindex="0" data-fp-action="set-display" data-mode="orig">僅原文</button>
              </div>
            </div>
          </div>

          <div class="fp-kpi-grid" id="fpKpiGrid">
            <div class="fp-kpi-card">
              <div class="fp-kpi-label"><span>📡 即時外國旅人動態</span><span>LIVE</span></div>
              <div class="fp-kpi-val is-cyan" id="fpKpiPosts">--</div>
              <div class="fp-kpi-meta" id="fpKpiPostsSub">多來源即時聚合中</div>
            </div>
            <div class="fp-kpi-card">
              <div class="fp-kpi-label"><span>📍 偵測活躍台灣景點</span><span>49 景點庫</span></div>
              <div class="fp-kpi-val is-warm" id="fpKpiSpots">--</div>
              <div class="fp-kpi-meta" id="fpKpiTopSpot">最夯景點計算中</div>
            </div>
            <div class="fp-kpi-card">
              <div class="fp-kpi-label"><span>🌏 最高聲量客源語系</span><span>社群佔比</span></div>
              <div class="fp-kpi-val is-green" id="fpKpiLang">--</div>
              <div class="fp-kpi-meta" id="fpKpiLangSub">即時語系分析中</div>
            </div>
            <div class="fp-kpi-card">
              <div class="fp-kpi-label"><span>🌍 可追蹤世界動向作者</span><span>航跡透視</span></div>
              <div class="fp-kpi-val is-violet" id="fpKpiTrackable">--</div>
              <div class="fp-kpi-meta">支援來台前 ➔ 台灣 ➔ 離台後航線</div>
            </div>
          </div>

          <div class="fp-search-row">
            <div class="fp-search-box">
              <span class="fp-search-icon" aria-hidden="true">🔍</span>
              <input type="search" id="fpSearchInput" class="fp-search-input fp-focusable" tabindex="0"
                placeholder="搜尋台灣景點、外文原文、繁中譯文、旅人名稱或關鍵字（例如：九份、夜市、ramen、Jiufen、西門町）..."
                aria-label="搜尋台灣旅人動態" />
              <button type="button" id="fpSearchClear" class="fp-search-clear fp-focusable" tabindex="0" data-fp-action="clear-search" aria-label="清除搜尋" hidden>&times;</button>
            </div>
          </div>
        </header>

        <section class="fp-filter-panel" aria-label="多維度動態篩選器">
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">📍 台灣區域</span>
            <div class="fp-pill-strip" id="fpRegionPills"></div>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">🗣️ 客源語系</span>
            <div class="fp-pill-strip" id="fpLangPills"></div>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">🛰️ 來源平台</span>
            <div class="fp-pill-strip" id="fpPlatformPills"></div>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">⚡ 快速檢視</span>
            <div class="fp-pill-strip" id="fpQuickToggles"></div>
          </div>
        </section>

        <section class="fp-stage-grid" aria-label="全台即時熱點地圖與人流分析">
          <div class="fp-panel">
            <div class="fp-panel-header">
              <div>
                <div class="fp-panel-title">🗺️ 全台國際旅人熱點與跨縣市移動走廊</div>
                <div class="fp-panel-sub">點擊任一圓點即開啟景點深度資訊、4K 實況鏡頭、Wikimedia 實拍與各社群打卡評論</div>
              </div>
            </div>
            <div class="fp-map-wrapper">
              <div id="fpTaiwanMap" class="fp-leaflet-map" aria-label="台灣即時旅人熱點地圖"></div>
              <div class="fp-map-toolbar">
                <button type="button" id="fpBtnToggleHotspots" class="fp-map-tool-btn active fp-focusable" tabindex="0" data-fp-action="toggle-hotspots">📍 景點熱點</button>
                <button type="button" id="fpBtnToggleCorridors" class="fp-map-tool-btn active fp-focusable" tabindex="0" data-fp-action="toggle-corridors">🔀 旅人移動走廊</button>
                <button type="button" id="fpBtnResetMap" class="fp-map-tool-btn fp-focusable" tabindex="0" data-fp-action="reset-map">🔄 重設全台視角</button>
              </div>
              <div class="fp-map-legend">
                <span class="fp-legend-item"><span class="fp-legend-dot" style="background:#f43f5e;"></span>高熱度聚焦</span>
                <span class="fp-legend-item"><span class="fp-legend-dot" style="background:#fb923c;"></span>熱門活躍</span>
                <span class="fp-legend-item"><span class="fp-legend-dot" style="background:#10b981;"></span>舒適漫遊</span>
                <span class="fp-legend-item"><span class="fp-legend-line"></span>跨縣市移動走廊</span>
              </div>
            </div>
          </div>

          <aside class="fp-panel" aria-label="熱門景點排行與各國人流分析">
            <div class="fp-side-tabs" role="tablist">
              <button type="button" role="tab" id="fpTabHotspots" class="fp-side-tab-btn active fp-focusable" tabindex="0" data-fp-action="side-tab" data-tab="hotspots" aria-selected="true">🔥 熱門景點即時榜</button>
              <button type="button" role="tab" id="fpTabAnalytics" class="fp-side-tab-btn fp-focusable" tabindex="0" data-fp-action="side-tab" data-tab="analytics" aria-selected="false">🌏 各國人流與客源對照</button>
            </div>
            <div class="fp-side-body" id="fpSideBody"></div>
          </aside>
        </section>

        <section aria-label="全社群即時打卡動態牆">
          <div class="fp-feed-section-head">
            <div class="fp-feed-title">
              <span>📸 全社群即時台灣旅人動態牆</span>
              <span class="fp-feed-count-badge" id="fpFeedCountBadge">0 則</span>
            </div>
            <div class="fp-panel-sub" id="fpFeedHintText">點擊貼文「🌍 追蹤世界動向」可透視該外國人來台前、台灣境內與離台後的全球航跡</div>
          </div>
          <div class="fp-feed-grid" id="fpFeedGrid">
            <div class="fp-skeleton-card"></div>
            <div class="fp-skeleton-card"></div>
            <div class="fp-skeleton-card"></div>
          </div>
          <div class="fp-load-more-wrap" id="fpLoadMoreWrap" hidden>
            <button type="button" class="fp-btn fp-btn-primary fp-focusable" tabindex="0" data-fp-action="load-more">
              載入更多動態
            </button>
          </div>
        </section>
      `;

      this._renderFilterBars();
    }

    /* ---------------- 建立 4 個標準契約彈窗 DOM ---------------- */
    _ensureModalsDom() {
      const modalDefs = [
        {
          id: 'fpSpotModal',
          cls: '',
          title: '📍 台灣景點全維度即時資訊',
          subtitle: '4K 實況鏡頭 ‧ 即時天候 ‧ Wikimedia 實拍 ‧ 國際評價矩陣'
        },
        {
          id: 'fpAuthorModal',
          cls: '',
          title: '🌍 外國旅人全球動向透視 (World Footprint)',
          subtitle: '從公開貼文推論來台前 ➔ 台灣境內 ➔ 離台後的跨國航跡與時間軸'
        },
        {
          id: 'fpByokModal',
          cls: 'is-compact',
          title: '🔑 進階 API 串接 & 社群貼文預覽器',
          subtitle: '免金鑰 IG/Threads/FB/TikTok oEmbed 預覽 ‧ 本機加密儲存 BYOK 金鑰'
        },
        {
          id: 'fpPhotoModal',
          cls: 'is-photo',
          title: '🖼️ 旅人現場實拍高畫質燈箱',
          subtitle: '支援鍵盤左右方向鍵切換上下張照片'
        }
      ];

      for (let i = 0; i < modalDefs.length; i++) {
        const def = modalDefs[i];
        if (document.getElementById(def.id)) continue;
        const overlay = document.createElement('div');
        overlay.id = def.id;
        overlay.className = 'fp-modal-overlay';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-hidden', 'true');
        overlay.setAttribute('aria-labelledby', `${def.id}Title`);
        overlay.innerHTML = `
          <div class="fp-modal-dialog ${def.cls}">
            <div class="fp-modal-header">
              <div class="fp-modal-title-wrap">
                <h2 class="fp-modal-title" id="${def.id}Title">${escapeHtml(def.title)}</h2>
                <div class="fp-modal-subtitle" id="${def.id}Subtitle">${escapeHtml(def.subtitle)}</div>
              </div>
              <button type="button" class="fp-modal-close fp-focusable" tabindex="0" data-fp-close-modal="${def.id}" aria-label="關閉視窗">&times;</button>
            </div>
            <div class="fp-modal-body" id="${def.id}Body"></div>
          </div>
        `;
        overlay.addEventListener('click', this._boundModalClick);
        document.body.appendChild(overlay);
      }
    }

    _openModal(modalId) {
      const el = document.getElementById(modalId);
      if (!el) return;
      this._lastModalTriggers.set(modalId, document.activeElement);
      el.classList.add('active');
      el.setAttribute('aria-hidden', 'false');
      const closeBtn = el.querySelector('.fp-modal-close');
      if (closeBtn) {
        requestAnimationFrame(() => {
          try { closeBtn.focus(); } catch (_) {}
        });
      }
    }

    _closeModal(modalId) {
      const el = document.getElementById(modalId);
      if (!el || !el.classList.contains('active')) return false;
      el.classList.remove('active');
      el.setAttribute('aria-hidden', 'true');
      const trigger = this._lastModalTriggers.get(modalId);
      this._lastModalTriggers.delete(modalId);
      if (trigger && typeof trigger.focus === 'function' && document.contains(trigger)) {
        try { trigger.focus(); } catch (_) {}
      }
      return true;
    }

    // 供 Escape 鍵與 Android MainActivity.kt 返回鍵依序呼叫
    closeActiveModal() {
      const order = ['fpPhotoModal', 'fpByokModal', 'fpAuthorModal', 'fpSpotModal'];
      for (let i = 0; i < order.length; i++) {
        const el = document.getElementById(order[i]);
        if (el && el.classList.contains('active')) {
          this._closeModal(order[i]);
          return true;
        }
      }
      return false;
    }

    /* ---------------- 事件綁定與 TV D-Pad 鍵盤支援 ---------------- */
    _bindEvents(root) {
      root.addEventListener('click', this._boundContainerClick);
      document.addEventListener('keydown', this._boundKeydown);

      const searchInput = document.getElementById('fpSearchInput');
      if (searchInput) {
        searchInput.addEventListener('input', () => {
          const val = searchInput.value;
          const clr = document.getElementById('fpSearchClear');
          if (clr) clr.hidden = !val;
          clearTimeout(this._searchDebounce);
          this._searchDebounce = setTimeout(() => {
            this.filters.query = val.trim();
            this.visibleLimit = PAGE_SIZE;
            this._renderFeed();
          }, 180);
        });
      }
    }

    _onGlobalKeydown(e) {
      // 照片燈箱左右鍵切換
      const photoModal = document.getElementById('fpPhotoModal');
      if (photoModal && photoModal.classList.contains('active')) {
        if (e.key === 'ArrowLeft') { e.preventDefault(); this._stepPhotoModal(-1); return; }
        if (e.key === 'ArrowRight') { e.preventDefault(); this._stepPhotoModal(1); return; }
      }

      // TV D-Pad / 鍵盤無障礙：在非原生 button/a/input 上按 Enter 或 Space 觸發 click
      if ((e.key === 'Enter' || e.key === ' ') && document.activeElement) {
        const el = document.activeElement;
        if (el.classList && el.classList.contains('fp-focusable')) {
          const tag = el.tagName;
          if (tag !== 'BUTTON' && tag !== 'A' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
            e.preventDefault();
            el.click();
          }
        }
      }
    }

    _onContainerClick(e) {
      const target = e.target.closest('[data-fp-action]');
      if (!target) return;
      const action = target.getAttribute('data-fp-action');
      this._handleAction(action, target, e);
    }

    _onModalClick(e) {
      if (e.target.classList && e.target.classList.contains('fp-modal-overlay')) {
        this._closeModal(e.target.id);
        return;
      }
      const closeBtn = e.target.closest('[data-fp-close-modal]');
      if (closeBtn) {
        this._closeModal(closeBtn.getAttribute('data-fp-close-modal'));
        return;
      }
      const actionEl = e.target.closest('[data-fp-action]');
      if (actionEl) {
        this._handleAction(actionEl.getAttribute('data-fp-action'), actionEl, e);
      }
    }

    _handleAction(action, el, e) {
      switch (action) {
        case 'refresh':
          triggerHapticFeedback();
          this.loadFeed(true);
          break;
        case 'open-byok':
          triggerHapticFeedback();
          this.openByokModal();
          break;
        case 'set-display': {
          const mode = el.getAttribute('data-mode');
          if (mode === 'bilingual' || mode === 'zh' || mode === 'orig') {
            this.displayMode = mode;
            try { localStorage.setItem(STORAGE_KEYS.displayMode, mode); } catch (_) {}
            document.querySelectorAll('.fp-seg-btn[data-fp-action="set-display"]').forEach((b) => {
              b.classList.toggle('active', b.getAttribute('data-mode') === mode);
            });
            this._renderFeed();
          }
          break;
        }
        case 'clear-search': {
          const inp = document.getElementById('fpSearchInput');
          const clr = document.getElementById('fpSearchClear');
          if (inp) inp.value = '';
          if (clr) clr.hidden = true;
          this.filters.query = '';
          this.visibleLimit = PAGE_SIZE;
          this._renderFeed();
          break;
        }
        case 'filter-region':
          this.filters.region = el.getAttribute('data-val') || 'all';
          this.visibleLimit = PAGE_SIZE;
          this._renderFilterBars();
          this._renderMapOverlays();
          this._renderSidePanel();
          this._renderFeed();
          break;
        case 'filter-lang':
          this.filters.lang = el.getAttribute('data-val') || 'all';
          this.visibleLimit = PAGE_SIZE;
          this._renderFilterBars();
          this._renderSidePanel();
          this._renderFeed();
          break;
        case 'filter-platform':
          this.filters.platform = el.getAttribute('data-val') || 'all';
          this.visibleLimit = PAGE_SIZE;
          this._renderFilterBars();
          this._renderFeed();
          break;
        case 'toggle-photos':
          this.filters.onlyPhotos = !this.filters.onlyPhotos;
          this.visibleLimit = PAGE_SIZE;
          this._renderFilterBars();
          this._renderFeed();
          break;
        case 'toggle-trackable':
          this.filters.onlyTrackable = !this.filters.onlyTrackable;
          this.visibleLimit = PAGE_SIZE;
          this._renderFilterBars();
          this._renderFeed();
          break;
        case 'set-sort':
          this.filters.sort = el.getAttribute('data-val') === 'hot' ? 'hot' : 'latest';
          this.visibleLimit = PAGE_SIZE;
          this._renderFilterBars();
          this._renderFeed();
          break;
        case 'clear-spot-filter':
          this.filters.spotId = '';
          this.visibleLimit = PAGE_SIZE;
          this._renderFilterBars();
          this._renderSidePanel();
          this._renderFeed();
          break;
        case 'filter-by-spot': {
          const sid = el.getAttribute('data-spot-id') || '';
          this.filters.spotId = this.filters.spotId === sid ? '' : sid;
          this.visibleLimit = PAGE_SIZE;
          this._closeModal('fpSpotModal');
          this._renderFilterBars();
          this._renderSidePanel();
          this._renderFeed();
          const feedGrid = document.getElementById('fpFeedGrid');
          if (feedGrid) feedGrid.scrollIntoView({ behavior: 'smooth', block: 'start' });
          break;
        }
        case 'reset-filters':
          this.filters = { region: 'all', lang: 'all', platform: 'all', spotId: '', onlyPhotos: false, onlyTrackable: false, sort: 'latest', query: '' };
          const inp2 = document.getElementById('fpSearchInput');
          if (inp2) inp2.value = '';
          const clr2 = document.getElementById('fpSearchClear');
          if (clr2) clr2.hidden = true;
          this.visibleLimit = PAGE_SIZE;
          this._renderFilterBars();
          this._renderMapOverlays();
          this._renderSidePanel();
          this._renderFeed();
          break;
        case 'toggle-hotspots':
          this.showHotspots = !this.showHotspots;
          el.classList.toggle('active', this.showHotspots);
          this._renderMapOverlays();
          break;
        case 'toggle-corridors':
          this.showCorridors = !this.showCorridors;
          el.classList.toggle('active', this.showCorridors);
          this._renderMapOverlays();
          break;
        case 'reset-map':
          if (this.mainMap) this.mainMap.flyTo([23.75, 120.95], 7.4, { duration: 0.7 });
          break;
        case 'side-tab': {
          const tab = el.getAttribute('data-tab') === 'analytics' ? 'analytics' : 'hotspots';
          this.sideTab = tab;
          document.getElementById('fpTabHotspots')?.classList.toggle('active', tab === 'hotspots');
          document.getElementById('fpTabAnalytics')?.classList.toggle('active', tab === 'analytics');
          document.getElementById('fpTabHotspots')?.setAttribute('aria-selected', String(tab === 'hotspots'));
          document.getElementById('fpTabAnalytics')?.setAttribute('aria-selected', String(tab === 'analytics'));
          this._renderSidePanel();
          break;
        }
        case 'open-spot': {
          const spotId = el.getAttribute('data-spot-id');
          if (spotId) this.openSpotModal(spotId);
          break;
        }
        case 'open-spot-by-name': {
          const name = el.getAttribute('data-spot-name') || '';
          const matched = TAIWAN_SPOTS_CATALOG.find((s) => s.name.includes(name) || name.includes(s.name));
          if (matched) this.openSpotModal(matched.id);
          break;
        }
        case 'open-cam': {
          const camId = el.getAttribute('data-cam-id');
          if (camId) openStationCameraModal(camId);
          break;
        }
        case 'open-author': {
          const postId = el.getAttribute('data-post-id');
          const post = this.postsById.get(postId);
          if (post) this.openAuthorFootprint(post.author, post);
          break;
        }
        case 'translate-post': {
          const postId = el.getAttribute('data-post-id');
          if (postId) this._translateSinglePost(postId, el);
          break;
        }
        case 'toggle-expand': {
          const card = el.closest('.fp-post-card');
          if (!card) break;
          const orig = card.querySelector('.fp-text-orig');
          if (orig) {
            const expanded = !orig.classList.toggle('fp-text-clamped');
            el.textContent = expanded ? '收合原文 ▲' : '展開全文 ▼';
          }
          break;
        }
        case 'open-photo': {
          const postId = el.getAttribute('data-post-id');
          const idx = Number(el.getAttribute('data-photo-idx')) || 0;
          const post = this.postsById.get(postId);
          if (post && post.images.length > 0) {
            this.openPhotoModal(post.images, idx, {
              authorName: post.author.name,
              caption: post.textZh || post.text,
              url: post.url,
              spots: post.spots
            });
          }
          break;
        }
        case 'open-wiki-photo': {
          const idx = Number(el.getAttribute('data-photo-idx')) || 0;
          if (this._currentSpotWikiPhotos && this._currentSpotWikiPhotos.length > 0) {
            this.openPhotoModal(this._currentSpotWikiPhotos, idx, {
              authorName: 'Wikimedia Commons 實拍圖庫',
              caption: this._currentSpotWikiPhotos[idx]?.title || '',
              url: this._currentSpotWikiPhotos[idx]?.url || ''
            });
          }
          break;
        }
        case 'photo-prev':
          this._stepPhotoModal(-1);
          break;
        case 'photo-next':
          this._stepPhotoModal(1);
          break;
        case 'load-more':
          this.visibleLimit += PAGE_SIZE;
          this._renderFeed();
          break;
        case 'author-view-world':
          this._fitAuthorMap('world');
          break;
        case 'author-view-taiwan':
          this._fitAuthorMap('taiwan');
          break;
        case 'author-subtab':
          this.activeAuthorSubTab = el.getAttribute('data-tab') === 'all' ? 'all' : 'timeline';
          this._renderAuthorTimelineArea();
          break;
        case 'author-fly-stop': {
          const idx = Number(el.getAttribute('data-stop-idx'));
          if (Number.isFinite(idx)) this._focusAuthorStop(idx);
          break;
        }
        case 'translate-inline': {
          const targetId = el.getAttribute('data-target-id');
          const rawText = el.getAttribute('data-raw-text') || '';
          const srcLang = el.getAttribute('data-src-lang') || 'auto';
          this._translateInlineTarget(targetId, rawText, srcLang, el);
          break;
        }
        case 'save-byok':
          this._handleSaveByok();
          break;
        case 'clear-byok':
          this._handleClearByok();
          break;
        case 'run-oembed':
          this._handleRunOembed();
          break;
        default:
          break;
      }
    }

    /* ---------------- 三端資料載入與合併流程 ---------------- */
    async loadFeed(forceRefresh) {
      if (this.loading) return;
      this.loading = true;
      this.loadError = '';
      this._setRefreshButtonLoading(true);

      const collectedLists = [];
      let backendMeta = null;

      try {
        if (isLocalNode) {
          // 1. 本機 Node 優先呼叫代理 API
          let okBackend = false;
          try {
            const url = `/api/foreign-pulse/feed${forceRefresh ? '?refresh=1' : ''}`;
            const resp = await fetchWithTimeout(url, { method: 'GET' }, 15000);
            if (resp.ok) {
              const data = await resp.json();
              const arr = extractPostsArray(data).map(normalizePost).filter(Boolean);
              if (arr.length > 0) {
                collectedLists.push(arr);
                backendMeta = data;
                this.dataOriginLabel = '本機 Node 即時聚合引擎';
                okBackend = true;
              }
            }
          } catch (_) {}

          if (!okBackend) {
            // 降級讀靜態快照 + 補打 Bluesky 即時流
            const [snapRes, bskyRes] = await Promise.allSettled([
              this._fetchSnapshotJson(LOCAL_SNAPSHOT_URL),
              fetchBlueskyLivePosts()
            ]);
            if (snapRes.status === 'fulfilled' && snapRes.value) {
              backendMeta = snapRes.value;
              collectedLists.push(extractPostsArray(snapRes.value).map(normalizePost).filter(Boolean));
            }
            if (bskyRes.status === 'fulfilled' && bskyRes.value.length > 0) {
              collectedLists.push(bskyRes.value);
            }
            this.dataOriginLabel = '本機快照 + Bluesky 即時直連';
          }
        } else if (isAndroidApp) {
          // 2. Android App：雲端最新快照 + OkHttp 直連 Bluesky & Mastodon 平行拉取合併
          const [cloudSnapRes, bskyRes, mastoRes] = await Promise.allSettled([
            this._fetchAndroidBestSnapshot(),
            fetchBlueskyLivePosts(),
            fetchMastodonLivePosts()
          ]);

          if (cloudSnapRes.status === 'fulfilled' && cloudSnapRes.value) {
            backendMeta = cloudSnapRes.value.data;
            collectedLists.push(extractPostsArray(cloudSnapRes.value.data).map(normalizePost).filter(Boolean));
            this.dataOriginLabel = cloudSnapRes.value.originLabel;
          } else {
            this.dataOriginLabel = 'Android 直連即時動態';
          }
          if (bskyRes.status === 'fulfilled' && bskyRes.value.length > 0) {
            collectedLists.push(bskyRes.value);
          }
          if (mastoRes.status === 'fulfilled' && mastoRes.value.length > 0) {
            collectedLists.push(mastoRes.value);
          }
        } else {
          // 3. GitHub Pages 純靜態：先讀同源快照秒開，同時背景補打原生 CORS 的 Bluesky 即時動態
          const snapData = await this._fetchSnapshotJson(LOCAL_SNAPSHOT_URL);
          if (snapData) {
            backendMeta = snapData;
            const snapPosts = extractPostsArray(snapData).map(normalizePost).filter(Boolean);
            collectedLists.push(snapPosts);
            this.dataOriginLabel = '雲端快照 + Bluesky 即時補充';
            this._applyLoadedData(mergeAndDedupePosts(collectedLists), backendMeta);
          }
          try {
            const liveBsky = await fetchBlueskyLivePosts();
            if (liveBsky.length > 0) {
              collectedLists.push(liveBsky);
              if (!snapData) this.dataOriginLabel = 'Bluesky 即時公開動態';
            }
          } catch (_) {}
        }

        const merged = mergeAndDedupePosts(collectedLists);
        if (merged.length === 0) {
          this.loadError = '目前外部公開社群端點與快照資料暫時無法連線，請確認網路狀態後點擊「🔄 即時更新」重試。';
        }
        this._applyLoadedData(merged, backendMeta);
        if (forceRefresh && merged.length > 0) {
          showToastMsg(`已更新 ${merged.length} 則最新台灣國際旅人動態`, 'success');
        }
      } catch (err) {
        this.loadError = `資料載入失敗：${err && err.message ? err.message : '網路異常'}`;
        this._applyLoadedData(this.posts, backendMeta);
      } finally {
        this.loading = false;
        this._setRefreshButtonLoading(false);
      }
    }

    async _fetchSnapshotJson(url) {
      try {
        const sep = url.includes('?') ? '&' : '?';
        const resp = await fetchWithTimeout(`${url}${sep}_t=${Date.now()}`, { method: 'GET', cache: 'no-store' }, 9000);
        if (!resp.ok) return null;
        return await resp.json();
      } catch (_) {
        return null;
      }
    }

    async _fetchAndroidBestSnapshot() {
      const [rawRes, pagesRes] = await Promise.allSettled([
        this._fetchSnapshotJson(RAW_SNAPSHOT_URL),
        this._fetchSnapshotJson(PAGES_SNAPSHOT_URL)
      ]);
      if (rawRes.status === 'fulfilled' && rawRes.value) {
        return { data: rawRes.value, originLabel: 'GitHub 雲端快照 + Android 即時直連' };
      }
      if (pagesRes.status === 'fulfilled' && pagesRes.value) {
        return { data: pagesRes.value, originLabel: '雲端靜態快照 + Android 即時直連' };
      }
      const bundled = await this._fetchSnapshotJson(LOCAL_SNAPSHOT_URL);
      if (bundled) {
        return { data: bundled, originLabel: 'APK 內建快照 + Android 即時直連' };
      }
      return null;
    }

    _setRefreshButtonLoading(isLoading) {
      const btn = document.getElementById('fpBtnRefresh');
      const ico = document.getElementById('fpRefreshIcon');
      if (btn) btn.disabled = isLoading;
      if (ico) ico.classList.toggle('fp-spin', isLoading);
    }

    _applyLoadedData(posts, backendMeta) {
      this.posts = posts;
      this.postsById = new Map(posts.map((p) => [p.id, p]));
      this.lastUpdatedAt = Date.now();
      this._recomputeAnalytics(backendMeta);
      this._renderHeroStatusAndKpis();
      this._renderFilterBars();
      this._renderMapOverlays();
      this._renderSidePanel();
      this._renderFeed();
    }

    /* ---------------- 即時分析：景點熱度、語系佔比、人潮移動走廊 ---------------- */
    _recomputeAnalytics(backendMeta) {
      // 1. 來源平台統計
      const srcCounts = { bluesky: 0, mastodon: 0, flickr: 0, reddit: 0, news: 0 };
      const langCounts = {};
      const spotStats = new Map();

      for (let i = 0; i < TAIWAN_SPOTS_CATALOG.length; i++) {
        const s = TAIWAN_SPOTS_CATALOG[i];
        spotStats.set(s.id, {
          spot: s,
          postCount: 0,
          photoCount: 0,
          heatScore: 0,
          langCounts: {},
          posts: []
        });
      }

      // 合併後端提供的景點額外詮釋資料與基準資料（若有）
      if (backendMeta && backendMeta.inboundBenchmark && Array.isArray(backendMeta.inboundBenchmark.markets)) {
        this.officialBenchmark = backendMeta.inboundBenchmark;
      }
      if (backendMeta && backendMeta.sources && typeof backendMeta.sources === 'object') {
        this.backendSourcesStatus = backendMeta.sources;
      }

      const backendSpots = backendMeta && (Array.isArray(backendMeta.spots) ? backendMeta.spots : (Array.isArray(backendMeta.hotspots) ? backendMeta.hotspots : []));
      if (Array.isArray(backendSpots)) {
        for (let i = 0; i < backendSpots.length; i++) {
          const bs = backendSpots[i];
          if (bs && bs.id && spotStats.has(bs.id)) {
            const st = spotStats.get(bs.id);
            st.heatScore = Math.max(st.heatScore, Number(bs.heatScore) || 0);
            if (bs.googleQuery) st.spot.googleQuery = bs.googleQuery;
            if (bs.category) st.spot.category = bs.category;
            if (Array.isArray(bs.camKeywords) && bs.camKeywords.length > 0) st.spot.camKeywords = bs.camKeywords;
          }
        }
      }

      const authorSpotsMap = new Map();
      const pairWeight = new Map();
      const bumpPair = (aId, bId, w) => {
        if (!aId || !bId || aId === bId) return;
        const key = aId < bId ? `${aId}__${bId}` : `${bId}__${aId}`;
        pairWeight.set(key, (pairWeight.get(key) || 0) + w);
      };

      for (let i = 0; i < this.posts.length; i++) {
        const p = this.posts[i];
        srcCounts[p.platform] = (srcCounts[p.platform] || 0) + 1;
        langCounts[p.langGroup] = (langCounts[p.langGroup] || 0) + 1;

        for (let j = 0; j < p.spots.length; j++) {
          const sp = p.spots[j];
          const st = spotStats.get(sp.id);
          if (!st) continue;
          st.postCount++;
          st.photoCount += p.images.length;
          st.heatScore += Math.max(10, Math.round(p.heatScore * 0.45) + (p.images.length > 0 ? 8 : 0));
          st.langCounts[p.langGroup] = (st.langCounts[p.langGroup] || 0) + 1;
          st.posts.push(p);
        }

        // 單篇貼文同時提及多個景點 -> 共現移動走廊
        if (p.spots.length >= 2) {
          for (let a = 0; a < p.spots.length - 1; a++) {
            for (let b = a + 1; b < p.spots.length; b++) {
              bumpPair(p.spots[a].id, p.spots[b].id, 2);
            }
          }
        }

        // 同一作者近期打卡不同景點 -> 跨景點動線走廊
        const aKey = `${p.platform}:${p.author.id || p.author.handle}`;
        if (p.spots.length > 0 && aKey.length > 5) {
          if (!authorSpotsMap.has(aKey)) authorSpotsMap.set(aKey, new Set());
          p.spots.forEach((sp) => authorSpotsMap.get(aKey).add(sp.id));
        }
      }

      authorSpotsMap.forEach((set) => {
        const arr = Array.from(set);
        for (let a = 0; a < arr.length - 1; a++) {
          for (let b = a + 1; b < arr.length; b++) {
            bumpPair(arr[a], arr[b], 3);
          }
        }
      });

      this.sourceStats = srcCounts;
      this.spotStatsMap = spotStats;

      // 景點熱度分級（珊瑚紅高熱度 / 琥珀橘熱門 / 翡翠綠舒適）
      const allStats = Array.from(spotStats.values());
      const maxHeat = Math.max(1, ...allStats.map((s) => s.heatScore));
      for (let i = 0; i < allStats.length; i++) {
        const st = allStats[i];
        const ratio = st.heatScore / maxHeat;
        if (st.postCount >= 4 || (st.postCount > 0 && ratio >= 0.62)) {
          st.heatLevel = 'hot';
          st.heatLabel = '高熱度聚焦';
          st.heatColor = '#f43f5e';
        } else if (st.postCount >= 2 || (st.postCount > 0 && ratio >= 0.25)) {
          st.heatLevel = 'warm';
          st.heatLabel = '熱門活躍';
          st.heatColor = '#fb923c';
        } else {
          st.heatLevel = 'cool';
          st.heatLabel = st.postCount > 0 ? '舒適漫遊' : '景點待機';
          st.heatColor = '#10b981';
        }
        st.topFlags = Object.entries(st.langCounts)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([grp]) => this._groupFlag(grp));
      }

      this.rankedSpots = allStats.sort((a, b) => (b.postCount - a.postCount) || (b.heatScore - a.heatScore));

      // 語系分佈排行
      const totalPosts = Math.max(1, this.posts.length);
      this.langDistribution = Object.entries(langCounts)
        .map(([group, count]) => ({
          group,
          flag: this._groupFlag(group),
          label: this._groupLabel(group),
          count,
          pct: Math.round((count / totalPosts) * 1000) / 10
        }))
        .sort((a, b) => b.count - a.count);

      // 整合後端與即時共現的人潮移動走廊
      const corridors = [];
      const backendCorridors = backendMeta && (Array.isArray(backendMeta.flowCorridors) ? backendMeta.flowCorridors : (Array.isArray(backendMeta.corridors) ? backendMeta.corridors : []));
      if (Array.isArray(backendCorridors)) {
        for (let i = 0; i < backendCorridors.length; i++) {
          const bc = backendCorridors[i];
          const fromSp = SPOTS_BY_ID.get(bc.fromId || bc.from) || (Number.isFinite(Number(bc.fromLat)) ? { id: bc.fromId || `f_${i}`, name: bc.fromName || '起點', lat: Number(bc.fromLat), lon: Number(bc.fromLon), region: 'all' } : null);
          const toSp = SPOTS_BY_ID.get(bc.toId || bc.to) || (Number.isFinite(Number(bc.toLat)) ? { id: bc.toId || `t_${i}`, name: bc.toName || '終點', lat: Number(bc.toLat), lon: Number(bc.toLon), region: 'all' } : null);
          if (fromSp && toSp) {
            corridors.push({
              from: fromSp,
              to: toSp,
              weight: Number(bc.observedCount || bc.weight || bc.count) || 1,
              label: bc.label || `${fromSp.name} ⇄ ${toSp.name}`,
              basisLabel: bc.basisLabel || '',
              isLive: bc.basis ? bc.basis === 'observed' : true
            });
          }
        }
      }

      pairWeight.forEach((weight, key) => {
        const [aId, bId] = key.split('__');
        const fromSp = SPOTS_BY_ID.get(aId);
        const toSp = SPOTS_BY_ID.get(bId);
        if (fromSp && toSp && !corridors.some((c) => (c.from.id === aId && c.to.id === bId) || (c.from.id === bId && c.to.id === aId))) {
          corridors.push({
            from: fromSp,
            to: toSp,
            weight,
            label: `${fromSp.name} ⇄ ${toSp.name}`,
            isLive: true
          });
        }
      });

      if (corridors.length < 4) {
        for (let i = 0; i < BASELINE_CORRIDORS.length; i++) {
          const bc = BASELINE_CORRIDORS[i];
          const fromSp = SPOTS_BY_ID.get(bc.from);
          const toSp = SPOTS_BY_ID.get(bc.to);
          if (fromSp && toSp && !corridors.some((c) => (c.from.id === bc.from && c.to.id === bc.to))) {
            corridors.push({ from: fromSp, to: toSp, weight: 1, label: bc.label, isLive: false });
          }
        }
      }

      this.flowCorridors = corridors.sort((a, b) => b.weight - a.weight).slice(0, 14);
    }

    _groupFlag(group) {
      const map = { ja: '🇯🇵', ko: '🇰🇷', en: '🇺🇸', th: '🇹🇭', vi: '🇻🇳', id: '🇮🇩', eu: '🇪🇺', zh: '🌏' };
      return map[group] || '🌍';
    }

    _groupLabel(group) {
      const map = { ja: '日語', ko: '韓語', en: '英語', th: '泰語', vi: '越語', id: '印尼語', eu: '歐洲語系', zh: '華語' };
      return map[group] || '其他語系';
    }

    /* ---------------- 渲染 Hero 狀態列與 4 張 KPI 卡 ---------------- */
    _renderHeroStatusAndKpis() {
      const strip = document.getElementById('fpSourceStrip');
      const liveDot = document.getElementById('fpHeroLiveDot');
      if (liveDot) {
        liveDot.className = 'fp-live-dot' + (this.posts.length === 0 ? ' is-err' : (this.loadError ? ' is-warn' : ''));
      }

      if (strip) {
        const s = this.sourceStats;
        const pills = [
          { icon: '🦋', name: 'Bluesky', count: s.bluesky || 0 },
          { icon: '🐘', name: 'Mastodon', count: s.mastodon || 0 },
          { icon: '📷', name: 'Flickr 實拍', count: s.flickr || 0 },
          { icon: '📰', name: '多國媒體 & Reddit', count: (s.news || 0) + (s.reddit || 0) }
        ];
        strip.innerHTML = pills.map((p) => `
          <span class="fp-source-pill">
            <span class="fp-live-dot ${p.count > 0 ? '' : 'is-warn'}"></span>
            <span>${p.icon} ${escapeHtml(p.name)}</span>
            <span class="fp-src-count">${p.count}</span>
          </span>
        `).join('') + `
          <span class="fp-source-pill is-updated">
            🕒 更新：${escapeHtml(formatTaiwanDateTime(this.lastUpdatedAt))}（${escapeHtml(this.dataOriginLabel || '連線中')}）
          </span>
        `;
      }

      // 4 張 KPI 卡片
      const activeSpots = this.rankedSpots.filter((s) => s.postCount > 0);
      const topSpot = activeSpots[0] || this.rankedSpots[0];
      const topLang = this.langDistribution[0];
      const trackableAuthors = new Set(
        this.posts.filter((p) => p.author.trackable).map((p) => `${p.platform}:${p.author.id || p.author.handle}`)
      ).size;
      const photoPostCount = this.posts.filter((p) => p.images.length > 0).length;

      const setTxt = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
      setTxt('fpKpiPosts', String(this.posts.length));
      setTxt('fpKpiPostsSub', `含 ${photoPostCount} 則現場實拍照片貼文`);
      setTxt('fpKpiSpots', `${activeSpots.length} / ${TAIWAN_SPOTS_CATALOG.length}`);
      setTxt('fpKpiTopSpot', topSpot && topSpot.postCount > 0 ? `最夯第 1 名：${topSpot.spot.name} (${topSpot.postCount} 則)` : '點擊地圖圓點瀏覽全台 49 處景點');
      setTxt('fpKpiLang', topLang ? `${topLang.flag} ${topLang.label}` : '--');
      setTxt('fpKpiLangSub', topLang ? `佔即時動態 ${topLang.pct}%（${topLang.count} 則）` : '等待即時動態更新');
      setTxt('fpKpiTrackable', String(trackableAuthors));
    }

    /* ---------------- 渲染多維度篩選膠囊列 ---------------- */
    _renderFilterBars() {
      const regionWrap = document.getElementById('fpRegionPills');
      if (regionWrap) {
        const regions = Object.values(REGION_META);
        regionWrap.innerHTML = regions.map((r) => `
          <button type="button" class="fp-pill fp-focusable ${this.filters.region === r.id ? 'active' : ''}" tabindex="0"
            data-fp-action="filter-region" data-val="${r.id}">${escapeHtml(r.label)}</button>
        `).join('');
      }

      const langWrap = document.getElementById('fpLangPills');
      if (langWrap) {
        const langs = [
          { id: 'all', label: '全部語系' },
          { id: 'ja', label: '🇯🇵 日語' },
          { id: 'ko', label: '🇰🇷 韓語' },
          { id: 'en', label: '🇺🇸 英語' },
          { id: 'th', label: '🇹🇭 泰語' },
          { id: 'vi', label: '🇻🇳 越語' },
          { id: 'id', label: '🇮🇩 印尼語' },
          { id: 'eu', label: '🇫🇷🇩🇪🇪🇸 歐語' },
          { id: 'zh', label: '🌏 華語' }
        ];
        langWrap.innerHTML = langs.map((l) => `
          <button type="button" class="fp-pill fp-focusable ${this.filters.lang === l.id ? 'active' : ''}" tabindex="0"
            data-fp-action="filter-lang" data-val="${l.id}">${escapeHtml(l.label)}</button>
        `).join('');
      }

      const platWrap = document.getElementById('fpPlatformPills');
      if (platWrap) {
        const plats = [
          { id: 'all', label: '全部來源' },
          { id: 'bluesky', label: '🦋 Bluesky' },
          { id: 'mastodon', label: '🐘 Mastodon' },
          { id: 'flickr', label: '📷 Flickr 實拍' },
          { id: 'media', label: '📰 多國旅遊新聞與 Reddit 討論' }
        ];
        platWrap.innerHTML = plats.map((p) => `
          <button type="button" class="fp-pill fp-focusable ${this.filters.platform === p.id ? 'active' : ''}" tabindex="0"
            data-fp-action="filter-platform" data-val="${p.id}">${escapeHtml(p.label)}</button>
        `).join('');
      }

      const quickWrap = document.getElementById('fpQuickToggles');
      if (quickWrap) {
        const spotChip = this.filters.spotId && SPOTS_BY_ID.has(this.filters.spotId)
          ? `<span class="fp-active-spot-chip">📍 景點篩選：${escapeHtml(SPOTS_BY_ID.get(this.filters.spotId).name)} <button type="button" class="fp-focusable" tabindex="0" data-fp-action="clear-spot-filter" aria-label="清除景點篩選">&times;</button></span>`
          : '';
        quickWrap.innerHTML = `
          <button type="button" class="fp-pill is-toggle fp-focusable ${this.filters.onlyPhotos ? 'active' : ''}" tabindex="0" data-fp-action="toggle-photos">📷 僅看有實拍照片</button>
          <button type="button" class="fp-pill is-toggle fp-focusable ${this.filters.onlyTrackable ? 'active' : ''}" tabindex="0" data-fp-action="toggle-trackable">🌍 僅看可追蹤世界動向</button>
          <button type="button" class="fp-pill fp-focusable ${this.filters.sort === 'latest' ? 'active' : ''}" tabindex="0" data-fp-action="set-sort" data-val="latest">🕒 依最新排序</button>
          <button type="button" class="fp-pill fp-focusable ${this.filters.sort === 'hot' ? 'active' : ''}" tabindex="0" data-fp-action="set-sort" data-val="hot">🔥 依熱度排序</button>
          ${spotChip}
        `;
      }
    }

    /* ---------------- 初始化與更新 Leaflet 台灣主地圖 ---------------- */
    async _initMainMap() {
      const container = document.getElementById('fpTaiwanMap');
      if (!container || this.mainMap) return;
      try {
        const L = typeof global.ensureLeafletLoaded === 'function'
          ? await global.ensureLeafletLoaded()
          : global.L;
        if (!L) return;

        this.mainMap = L.map(container, {
          center: [23.75, 120.95],
          zoom: 7.4,
          zoomSnap: 0.2,
          minZoom: 6,
          maxZoom: 16,
          scrollWheelZoom: true
        });
        this.mainTileLayer = this._createTileLayer(L, this._getCurrentTheme()).addTo(this.mainMap);
        this.corridorLayer = L.layerGroup().addTo(this.mainMap);
        this.hotspotLayer = L.layerGroup().addTo(this.mainMap);
        this._renderMapOverlays();
        setTimeout(() => {
          if (this.mainMap) this.mainMap.invalidateSize(true);
        }, 220);
      } catch (err) {
        console.warn('[ForeignPulse] Leaflet 載入失敗:', err);
      }
    }

    _renderMapOverlays() {
      if (!this.mainMap || !global.L) return;
      const L = global.L;
      this.hotspotLayer.clearLayers();
      this.corridorLayer.clearLayers();

      // 1. 跨縣市旅人移動走廊弧線
      if (this.showCorridors) {
        for (let i = 0; i < this.flowCorridors.length; i++) {
          const c = this.flowCorridors[i];
          if (this.filters.region !== 'all' && c.from.region !== this.filters.region && c.to.region !== this.filters.region) continue;
          const pts = computeCurvedArc([c.from.lat, c.from.lon], [c.to.lat, c.to.lon], i % 2 === 0 ? 0.16 : -0.16);
          const line = L.polyline(pts, {
            color: c.isLive ? '#38bdf8' : '#94a3b8',
            weight: Math.min(4.5, 1.8 + c.weight * 0.45),
            opacity: c.isLive ? 0.8 : 0.42,
            dashArray: c.isLive ? '8 6' : '4 8'
          });
          line.bindTooltip(
            `<strong>🔀 ${escapeHtml(c.label)}</strong><br/>${escapeHtml(c.basisLabel || (c.isLive ? `即時貼文共現權重：${c.weight}` : '經典跨縣市觀光走廊參考'))}`,
            { className: 'fp-leaflet-tooltip', sticky: true }
          );
          line.addTo(this.corridorLayer);
        }
      }

      // 2. 全台 49 處景點動態熱力圓點
      if (this.showHotspots) {
        const list = this.rankedSpots.length > 0
          ? this.rankedSpots
          : TAIWAN_SPOTS_CATALOG.map((s) => ({ spot: s, postCount: 0, photoCount: 0, heatLevel: 'cool', heatLabel: '景點待機', heatColor: '#10b981', topFlags: [] }));

        for (let i = 0; i < list.length; i++) {
          const st = list[i];
          const s = st.spot;
          if (this.filters.region !== 'all' && s.region !== this.filters.region) continue;

          const radius = st.postCount > 0 ? Math.min(20, 7 + Math.sqrt(st.postCount) * 3.8) : 5.5;
          // 外圈微光暈 (高熱度/熱門景點)
          if (st.postCount > 0) {
            L.circleMarker([s.lat, s.lon], {
              radius: radius + 5,
              stroke: false,
              fillColor: st.heatColor,
              fillOpacity: 0.2,
              interactive: false
            }).addTo(this.hotspotLayer);
          }

          const marker = L.circleMarker([s.lat, s.lon], {
            radius,
            color: '#ffffff',
            weight: this.filters.spotId === s.id ? 2.5 : 1.2,
            fillColor: st.heatColor,
            fillOpacity: st.postCount > 0 ? 0.9 : 0.58
          });

          const flagStr = st.topFlags.length > 0 ? ` ${st.topFlags.join(' ')}` : '';
          marker.bindTooltip(
            `<div style="line-height:1.45;">
              <strong>📍 ${escapeHtml(s.name)}</strong> <span style="opacity:0.75;">(${escapeHtml(s.city)})</span><br/>
              <span>狀態：${escapeHtml(st.heatLabel)}${flagStr}</span><br/>
              <span>即時貼文：<b>${st.postCount}</b> 則 ‧ 實拍：<b>${st.photoCount}</b> 張</span><br/>
              <span style="color:#38bdf8;">點擊開啟景點詳情、4K 實況與評論 ↗</span>
            </div>`,
            { className: 'fp-leaflet-tooltip', direction: 'top', offset: [0, -6] }
          );

          marker.on('click', () => {
            this.openSpotModal(s.id);
          });
          marker.addTo(this.hotspotLayer);
        }
      }
    }

    /* ---------------- 渲染右側雙分頁面板 (熱門景點即時榜 / 各國人流分析) ---------------- */
    _renderSidePanel() {
      const body = document.getElementById('fpSideBody');
      if (!body) return;

      if (this.sideTab === 'hotspots') {
        const filteredSpots = this.rankedSpots
          .filter((st) => this.filters.region === 'all' || st.spot.region === this.filters.region)
          .slice(0, 12);

        body.innerHTML = `
          <div class="fp-honest-note">
            ℹ️ 熱度燈號依即時公開社群提及數與照片活躍度綜合推算，點擊「📹 看4K實況」直接開啟站內高畫質現場鏡頭。
          </div>
          <div class="fp-hotspot-list">
            ${filteredSpots.map((st, idx) => {
              const s = st.spot;
              const cams = findMatchingCamerasForSpot(s, 1);
              const firstCam = cams[0] ? cams[0].cam : null;
              const rankCls = idx < 3 ? `rank-${idx + 1}` : '';
              const heatCls = `heat-${st.heatLevel}`;
              const isSelected = this.filters.spotId === s.id;
              return `
                <article class="fp-hotspot-item ${isSelected ? 'is-selected' : ''}">
                  <div class="fp-hotspot-top">
                    <span class="fp-hotspot-rank ${rankCls}">${idx + 1}</span>
                    <div class="fp-hotspot-info">
                      <div class="fp-hotspot-name">
                        <span>${escapeHtml(s.name)}</span>
                        <span class="fp-hotspot-city">${escapeHtml(s.city)}</span>
                      </div>
                    </div>
                    <span class="fp-heat-badge ${heatCls}">${escapeHtml(st.heatLabel)}</span>
                  </div>
                  <div class="fp-hotspot-meta">
                    <span class="fp-tabular">💬 ${st.postCount} 則動態 ‧ 📷 ${st.photoCount} 張實拍</span>
                    <span>${st.topFlags.length > 0 ? st.topFlags.join(' ') : '🇹🇼 全區監測'}</span>
                  </div>
                  <div class="fp-hotspot-actions">
                    ${firstCam ? `
                      <button type="button" class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0"
                        data-fp-action="open-cam" data-cam-id="${escapeHtml(firstCam.id)}" title="${escapeHtml(firstCam.name)}">
                        📹 看4K實況
                      </button>
                    ` : ''}
                    <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0"
                      data-fp-action="open-spot" data-spot-id="${escapeHtml(s.id)}">
                      🔍 詳情與評論
                    </button>
                    <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0"
                      data-fp-action="filter-by-spot" data-spot-id="${escapeHtml(s.id)}">
                      ${isSelected ? '✓ 取消篩選' : '篩選貼文'}
                    </button>
                  </div>
                </article>
              `;
            }).join('')}
          </div>
        `;
      } else {
        // 分頁 B: 即時社群語系聲量 + 官方來台客源國基準
        const maxLangCount = Math.max(1, ...this.langDistribution.map((d) => d.count));
        body.innerHTML = `
          <div class="fp-analytics-block">
            <div class="fp-analytics-title">
              <span>📊 即時社群語系聲量分佈（點擊直接篩選動態牆）</span>
              <span class="fp-tabular" style="font-size:0.72rem;color:var(--text-muted);">總計 ${this.posts.length} 則</span>
            </div>
            <div class="fp-bar-list">
              ${this.langDistribution.length > 0 ? this.langDistribution.map((item) => `
                <div class="fp-bar-row fp-focusable ${this.filters.lang === item.group ? 'active' : ''}" role="button" tabindex="0"
                  data-fp-action="filter-lang" data-val="${escapeHtml(item.group)}">
                  <div class="fp-bar-head">
                    <span>${item.flag} ${escapeHtml(item.label)}</span>
                    <span class="fp-tabular">${item.count} 則 (${item.pct}%)</span>
                  </div>
                  <div class="fp-bar-track">
                    <div class="fp-bar-fill" style="width:${Math.max(4, Math.round((item.count / maxLangCount) * 100))}%"></div>
                  </div>
                </div>
              `).join('') : '<div class="fp-honest-note">尚未取得即時語系資料，請按重新整理。</div>'}
            </div>
          </div>

          <div class="fp-analytics-block">
            <div class="fp-analytics-title">
              <span>🏛️ 官方來台客源國結構基準（交通部觀光署公開比例）</span>
            </div>
            <div class="fp-honest-note">
              ${escapeHtml((this.officialBenchmark && this.officialBenchmark.note) || '此區為交通部觀光署公開入境結構基準與各國旅客最愛 Top 景點，供與上方「即時社群語系聲量」交叉對照。點擊景點標籤可直接開啟詳情！')}
            </div>
            ${((this.officialBenchmark && Array.isArray(this.officialBenchmark.markets)) ? this.officialBenchmark.markets.map((m) => ({
              flag: m.flag || '🌍',
              country: m.name || m.country || '',
              share: Number(m.sharePct ?? m.share ?? 0),
              topSpots: Array.isArray(m.favSpots) ? m.favSpots : (Array.isArray(m.topSpots) ? m.topSpots : [])
            })) : OFFICIAL_INBOUND_BENCHMARKS).map((b) => `
              <div class="fp-official-card">
                <div class="fp-bar-head">
                  <span>${b.flag} ${escapeHtml(b.country)}</span>
                  <span class="fp-tabular" style="color:var(--fp-accent-warm);">約 ${b.share}%</span>
                </div>
                <div class="fp-bar-track" style="margin-top:5px;">
                  <div class="fp-bar-fill is-official" style="width:${Math.min(100, Math.round(b.share * 2.8))}%"></div>
                </div>
                <div class="fp-official-tags">
                  ${b.topSpots.map((spName) => `
                    <button type="button" class="fp-mini-tag fp-focusable" tabindex="0"
                      data-fp-action="open-spot-by-name" data-spot-name="${escapeHtml(spName)}">📍 ${escapeHtml(spName)}</button>
                  `).join('')}
                </div>
              </div>
            `).join('')}
          </div>
        `;
      }
    }

    /* ---------------- 過濾並渲染全社群即時打卡動態牆 ---------------- */
    _getFilteredPosts() {
      const f = this.filters;
      const q = f.query.toLowerCase();
      const filtered = this.posts.filter((p) => {
        if (f.region !== 'all') {
          if (!p.spots.some((s) => s.region === f.region)) return false;
        }
        if (f.lang !== 'all' && p.langGroup !== f.lang) return false;
        if (f.platform !== 'all') {
          if (f.platform === 'media') {
            if (p.platform !== 'news' && p.platform !== 'reddit') return false;
          } else if (p.platform !== f.platform) {
            return false;
          }
        }
        if (f.spotId && !p.spots.some((s) => s.id === f.spotId)) return false;
        if (f.onlyPhotos && p.images.length === 0) return false;
        if (f.onlyTrackable && !p.author.trackable) return false;
        if (q) {
          const hay = `${p.text} ${p.textZh} ${p.author.name} ${p.author.handle} ${p.spots.map((s) => `${s.name} ${s.en} ${s.city}`).join(' ')} ${p.tags.join(' ')}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      if (f.sort === 'hot') {
        filtered.sort((a, b) => (b.heatScore - a.heatScore) || (b.timestampMs - a.timestampMs));
      } else {
        filtered.sort((a, b) => b.timestampMs - a.timestampMs);
      }
      return filtered;
    }

    _renderFeed() {
      const grid = document.getElementById('fpFeedGrid');
      const countBadge = document.getElementById('fpFeedCountBadge');
      const loadMoreWrap = document.getElementById('fpLoadMoreWrap');
      if (!grid) return;

      const filtered = this._getFilteredPosts();
      if (countBadge) countBadge.textContent = `${filtered.length} 則動態`;

      if (filtered.length === 0) {
        if (loadMoreWrap) loadMoreWrap.hidden = true;
        grid.innerHTML = `
          <div class="fp-empty-state">
            <div style="font-size:2rem;">${this.loadError ? '📡' : '🔍'}</div>
            <h3>${this.loadError ? '暫時無法取得即時社群動態' : '目前篩選條件下尚無符合的旅人貼文'}</h3>
            <p style="font-size:0.84rem;margin-bottom:14px;">${escapeHtml(this.loadError || '請放寬區域、語系或關鍵字篩選條件，或點擊「即時更新」同步最新貼文。')}</p>
            <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">
              <button type="button" class="fp-btn fp-btn-primary fp-focusable" tabindex="0" data-fp-action="reset-filters">清除所有篩選</button>
              <button type="button" class="fp-btn fp-focusable" tabindex="0" data-fp-action="refresh">🔄 重新抓取即時動態</button>
            </div>
          </div>
        `;
        return;
      }

      const slice = filtered.slice(0, this.visibleLimit);
      grid.innerHTML = slice.map((p) => this._renderPostCardHtml(p)).join('');

      if (loadMoreWrap) {
        loadMoreWrap.hidden = filtered.length <= this.visibleLimit;
        const btn = loadMoreWrap.querySelector('button');
        if (btn) {
          btn.textContent = `載入更多動態（尚餘 ${filtered.length - this.visibleLimit} 則）`;
        }
      }
    }

    _renderPostCardHtml(p) {
      const safePostId = escapeHtml(p.id);
      const initialChar = escapeHtml((p.author.name || '旅').slice(0, 1).toUpperCase());
      const avatarHtml = p.author.avatar
        ? `<img class="fp-avatar" src="${escapeHtml(resolveImageUrl(p.author.avatar, false))}" alt="${escapeHtml(p.author.name)}" referrerpolicy="no-referrer" loading="lazy" onerror="this.onerror=null;this.src='${PLACEHOLDER_SVG}';" />`
        : `<span class="fp-avatar" aria-hidden="true">${p.flag || initialChar}</span>`;

      const spotsHtml = p.spots.length > 0
        ? `<div class="fp-post-spots">${p.spots.map((sp) => `
            <button type="button" class="fp-spot-chip fp-focusable" tabindex="0" data-fp-action="open-spot" data-spot-id="${escapeHtml(sp.id)}">
              📍 ${escapeHtml(sp.name)}
            </button>
          `).join('')}</div>`
        : '';

      const photoCount = p.images.length;
      const photosHtml = photoCount > 0
        ? `<div class="fp-photo-grid count-${Math.min(4, photoCount)}">
            ${p.images.slice(0, 4).map((im, idx) => {
              const imgSrc = resolveImageUrl(im.thumb || im.url, false);
              const proxyFallback = isLocalNode ? resolveImageUrl(im.thumb || im.url, true) : '';
              return `
                <button type="button" class="fp-photo-thumb-btn fp-focusable" tabindex="0"
                  data-fp-action="open-photo" data-post-id="${safePostId}" data-photo-idx="${idx}" aria-label="放大檢視實拍照片 ${idx + 1}">
                  <img src="${escapeHtml(imgSrc)}" alt="${escapeHtml(im.alt || p.author.name + ' 台灣實拍')}" referrerpolicy="no-referrer" loading="lazy"
                    data-proxy-url="${escapeHtml(proxyFallback)}"
                    onerror="if(this.dataset.proxyUrl && !this.dataset.retried){this.dataset.retried='1';this.src=this.dataset.proxyUrl;}else{this.onerror=null;this.src='${PLACEHOLDER_SVG}';}" />
                </button>
              `;
            }).join('')}
          </div>`
        : '';

      const isLongText = p.text.length > 170;
      const showZh = this.displayMode !== 'orig';
      const showOrig = this.displayMode !== 'zh' || !p.textZh;

      const zhBlockHtml = showZh
        ? (p.textZh
            ? `<div class="fp-text-zh-box" id="fpPostZh_${safePostId}">
                <div class="fp-text-label"><span>🇹🇼 繁體中文（台灣）翻譯</span></div>
                <div>${escapeHtml(p.textZh)}</div>
              </div>`
            : `<div id="fpPostZh_${safePostId}"></div>`)
        : '';

      const origBlockHtml = showOrig
        ? `<div class="fp-text-orig ${isLongText ? 'fp-text-clamped' : ''}">${escapeHtml(p.text)}</div>
           ${isLongText ? `<button type="button" class="fp-expand-btn fp-focusable" tabindex="0" data-fp-action="toggle-expand">展開全文 ▼</button>` : ''}`
        : '';

      const metricsArr = [];
      if (p.metrics.likes > 0) metricsArr.push(`❤️ ${p.metrics.likes}`);
      if (p.metrics.reposts > 0) metricsArr.push(`🔁 ${p.metrics.reposts}`);
      if (p.metrics.replies > 0) metricsArr.push(`💬 ${p.metrics.replies}`);

      const safeProfileUrl = sanitizeHttpUrl(p.author.profileUrl);
      const trackBtnHtml = p.author.trackable
        ? `<button type="button" class="fp-btn fp-btn-sm fp-btn-footprint fp-focusable" tabindex="0"
            data-fp-action="open-author" data-post-id="${safePostId}">
            🌍 追蹤世界動向
          </button>`
        : (safeProfileUrl
            ? `<a class="fp-btn fp-btn-sm fp-focusable" tabindex="0" href="${escapeHtml(safeProfileUrl)}" target="_blank" rel="noopener noreferrer">👤 查看來源頁面</a>`
            : '');

      const translateBtnHtml = !p.textZh
        ? `<button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="translate-post" data-post-id="${safePostId}">✨ 翻譯繁中</button>`
        : '';

      const safePostUrl = sanitizeHttpUrl(p.url);
      const extLinkHtml = safePostUrl
        ? `<a class="fp-btn fp-btn-sm fp-focusable" tabindex="0" href="${escapeHtml(safePostUrl)}" target="_blank" rel="noopener noreferrer">↗ 原貼文</a>`
        : '';

      return `
        <article class="fp-post-card" data-post-id="${safePostId}">
          <div class="fp-post-header">
            ${avatarHtml}
            <div class="fp-author-meta">
              <div class="fp-author-name-row">
                <span class="fp-author-name" title="${escapeHtml(p.author.name)}">${escapeHtml(p.author.name)}</span>
                <span class="fp-platform-badge ${p.platformCss}">${p.platformIcon} ${escapeHtml(p.platformLabel)}</span>
                <span class="fp-lang-badge">${p.flag} ${escapeHtml(p.langLabel)}</span>
              </div>
              <div class="fp-post-submeta">
                ${p.author.handle ? `<span class="fp-author-handle">@${escapeHtml(p.author.handle.replace(/^@/, ''))}</span><span>‧</span>` : ''}
                <span title="台灣時間 ${escapeHtml(formatTaiwanDateTime(p.timestampMs))}">${escapeHtml(formatRelativeTime(p.timestampMs))} (${escapeHtml(formatTaiwanDateTime(p.timestampMs))})</span>
              </div>
            </div>
          </div>

          ${spotsHtml}
          ${photosHtml}

          <div class="fp-post-body">
            ${zhBlockHtml}
            ${origBlockHtml}
          </div>

          ${metricsArr.length > 0 ? `<div class="fp-post-metrics">${metricsArr.map((m) => `<span>${escapeHtml(m)}</span>`).join('')}</div>` : ''}

          <div class="fp-post-footer">
            ${trackBtnHtml}
            ${translateBtnHtml}
            ${extLinkHtml}
          </div>
        </article>
      `;
    }

    async _translateSinglePost(postId, btnEl) {
      const post = this.postsById.get(postId);
      if (!post) return;
      if (btnEl) {
        btnEl.disabled = true;
        btnEl.textContent = '⏳ 翻譯中...';
      }
      const zh = await translateText(post.text, post.lang);
      if (zh) {
        post.textZh = zh;
        this._renderFeed();
      } else {
        if (btnEl) {
          btnEl.disabled = false;
          btnEl.textContent = '✨ 重試翻譯';
        }
        showToastMsg('即時翻譯服務暫時忙碌，請稍後再試或於「進階串接」設定 DeepL 金鑰', 'warning');
      }
    }

    async _translateInlineTarget(targetId, rawText, srcLang, btnEl) {
      const box = targetId ? document.getElementById(targetId) : null;
      if (!box || !rawText) return;
      if (btnEl) {
        btnEl.disabled = true;
        btnEl.textContent = '⏳ 翻譯中...';
      }
      const zh = await translateText(rawText, srcLang);
      if (zh) {
        box.innerHTML = `<div class="fp-text-zh-box" style="margin-top:8px;"><div class="fp-text-label"><span>🇹🇼 繁體中文（台灣）翻譯</span></div><div>${escapeHtml(zh)}</div></div>`;
        if (btnEl) btnEl.hidden = true;
      } else {
        if (btnEl) {
          btnEl.disabled = false;
          btnEl.textContent = '✨ 重試翻譯';
        }
        showToastMsg('目前翻譯通道暫時無回應，請稍後重試', 'warning');
      }
    }

    /* --------------------------------------------------------------------------
     * 十三、彈窗 1：#fpAuthorModal 外國旅人整個世界動向透視窗
     * -------------------------------------------------------------------------- */
    async openAuthorFootprint(author, seedPost) {
      triggerHapticFeedback();
      const titleEl = document.getElementById('fpAuthorModalTitle');
      const subEl = document.getElementById('fpAuthorModalSubtitle');
      const bodyEl = document.getElementById('fpAuthorModalBody');
      if (!bodyEl) return;

      if (titleEl) titleEl.textContent = `🌍 ${author.name || '國際旅人'} 的全球旅行動向 (World Footprint)`;
      if (subEl) subEl.textContent = `${seedPost ? seedPost.platformIcon + ' ' + seedPost.platformLabel : ''} ${author.handle ? '@' + author.handle.replace(/^@/, '') : ''} ‧ 正在即時解析公開動態與全球城市座標...`;

      bodyEl.innerHTML = `
        <div class="fp-honest-note">⏳ 正在從公開社群抓取該旅人近期貼文並以球面大圓演算法推論「來台前 ➔ 台灣境內 ➔ 離台後」全球航跡...</div>
        <div class="fp-skeleton-card" style="height:340px;"></div>
      `;
      this._openModal('fpAuthorModal');

      const data = await fetchAuthorFootprint(author, seedPost);
      this.activeAuthorData = data;
      this.activeAuthorSubTab = 'timeline';
      this._renderAuthorModalContent(data);
    }

    _renderAuthorModalContent(data) {
      const subEl = document.getElementById('fpAuthorModalSubtitle');
      const bodyEl = document.getElementById('fpAuthorModalBody');
      if (!bodyEl) return;

      const a = data.author || {};
      if (subEl) {
        subEl.textContent = `${a.handle ? '@' + a.handle.replace(/^@/, '') : ''} ${a.followersCount ? `‧ ${a.followersCount.toLocaleString()} 位追蹤者` : ''} ‧ 已辨識 ${data.stops.length} 個地點足跡 / 共 ${data.allPosts.length} 則公開貼文`;
      }

      const flagsHtml = data.countriesVisited.length > 0
        ? data.countriesVisited.map((c) => `<span class="fp-country-chip">${escapeHtml(c.flag || '🌍')} ${escapeHtml(c.country)} (${c.count})</span>`).join('')
        : '<span class="fp-country-chip">🇹🇼 台灣</span>';

      bodyEl.innerHTML = `
        <div class="fp-author-banner">
          <div style="flex:1;min-width:220px;">
            <div style="font-weight:800;font-size:0.95rem;">${escapeHtml(a.name || '國際旅人')} ${a.profileUrl ? `<a href="${escapeHtml(a.profileUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--fp-accent);font-size:0.78rem;margin-left:6px;">↗ 原始個人頁面</a>` : ''}</div>
            ${a.bio ? `<div style="font-size:0.78rem;color:var(--text-muted);margin-top:4px;line-height:1.45;">${escapeHtml(a.bio.slice(0, 220))}</div>` : ''}
            <div class="fp-country-flags">${flagsHtml}</div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" data-fp-action="author-view-world">🌍 全球全覽</button>
            <button type="button" class="fp-btn fp-btn-sm fp-btn-warm fp-focusable" tabindex="0" data-fp-action="author-view-taiwan">🇹🇼 聚焦台灣</button>
          </div>
        </div>

        <div class="fp-honest-note">
          ℹ️ 透明推論說明：本航跡完全依據該作者公開貼文提及之城市與台灣景點自動依時間排序推論，並非 GPS 即時定位追蹤；跨太平洋航線採用 SLERP 球面大圓弧線繪製。
        </div>

        <div class="fp-phase-stats">
          <div class="fp-phase-card phase-before">
            <div class="fp-phase-title">🔵 來台前行蹤</div>
            <div class="fp-phase-count" style="color:#38bdf8;">${data.phaseCounts.before} 站</div>
          </div>
          <div class="fp-phase-card phase-taiwan">
            <div class="fp-phase-title">🟠 台灣境內足跡</div>
            <div class="fp-phase-count" style="color:#fb923c;">${data.phaseCounts.taiwan} 站</div>
          </div>
          <div class="fp-phase-card phase-after">
            <div class="fp-phase-title">🟢 離台後去向</div>
            <div class="fp-phase-count" style="color:#34d399;">${data.phaseCounts.after} 站</div>
          </div>
        </div>

        <div class="fp-author-map-box">
          <div id="fpAuthorLeafletMap" class="fp-leaflet-map" aria-label="旅人全球大圓航跡地圖"></div>
          <div class="fp-map-legend">
            <span class="fp-legend-item"><span class="fp-legend-line" style="border-top-color:#38bdf8;"></span>來台前</span>
            <span class="fp-legend-item"><span class="fp-legend-line" style="border-top-color:#fb923c;border-top-style:solid;"></span>台灣境內</span>
            <span class="fp-legend-item"><span class="fp-legend-line" style="border-top-color:#34d399;border-top-style:dotted;"></span>離台後</span>
          </div>
        </div>

        <div class="fp-author-subtabs">
          <button type="button" id="fpAuthorTabTimeline" class="fp-pill active fp-focusable" tabindex="0" data-fp-action="author-subtab" data-tab="timeline">🧭 三階段航跡時間軸 (${data.stops.length})</button>
          <button type="button" id="fpAuthorTabAll" class="fp-pill fp-focusable" tabindex="0" data-fp-action="author-subtab" data-tab="all">📝 完整近期公開貼文 (${data.allPosts.length})</button>
        </div>

        <div id="fpAuthorTimelineContainer" class="fp-timeline-list"></div>
      `;

      this._renderAuthorTimelineArea();
      this._initAndDrawAuthorMap(data);
    }

    async _initAndDrawAuthorMap(data) {
      const container = document.getElementById('fpAuthorLeafletMap');
      if (!container) return;

      if (this.authorMap) {
        try { this.authorMap.remove(); } catch (_) {}
        this.authorMap = null;
      }
      this.authorMarkerByIdx.clear();

      try {
        const L = typeof global.ensureLeafletLoaded === 'function'
          ? await global.ensureLeafletLoaded()
          : global.L;
        if (!L) return;

        this.authorMap = L.map(container, {
          center: [23.8, 121.0],
          zoom: 3,
          minZoom: 2,
          maxZoom: 15,
          worldCopyJump: true
        });
        this.authorTileLayer = this._createTileLayer(L, this._getCurrentTheme()).addTo(this.authorMap);
        this.authorOverlayLayer = L.layerGroup().addTo(this.authorMap);

        const stops = data.stops || [];
        // 繪製三階段大圓弧線 (SLERP 24 段 + ±180° 換日線拆線)
        for (let i = 0; i < stops.length - 1; i++) {
          const s1 = stops[i];
          const s2 = stops[i + 1];
          if (Math.abs(s1.lat - s2.lat) < 0.005 && Math.abs(s1.lon - s2.lon) < 0.005) continue;

          const segPhase = (s1.phase === 'taiwan' && s2.phase === 'taiwan')
            ? 'taiwan'
            : (s2.phase === 'after' || s1.phase === 'after' ? 'after' : 'before');

          const style = segPhase === 'taiwan'
            ? { color: '#fb923c', weight: 3.2, opacity: 0.92 }
            : (segPhase === 'after'
                ? { color: '#34d399', weight: 2.6, opacity: 0.88, dashArray: '3 7' }
                : { color: '#38bdf8', weight: 2.6, opacity: 0.86, dashArray: '8 6' });

          const segments = computeGreatCircleSegments([s1.lat, s1.lon], [s2.lat, s2.lon], 24);
          for (let k = 0; k < segments.length; k++) {
            L.polyline(segments[k], style).addTo(this.authorOverlayLayer);
          }
        }

        // 繪製站點編號圓點
        for (let i = 0; i < stops.length; i++) {
          const st = stops[i];
          const color = st.phase === 'taiwan' ? '#fb923c' : (st.phase === 'after' ? '#34d399' : '#38bdf8');
          const marker = L.circleMarker([st.lat, st.lon], {
            radius: st.phase === 'taiwan' ? 8 : 7,
            color: '#ffffff',
            weight: 2,
            fillColor: color,
            fillOpacity: 0.94
          });
          const phaseLabel = st.phase === 'taiwan' ? '🟠 台灣境內' : (st.phase === 'after' ? '🟢 離台後' : '🔵 來台前');
          marker.bindTooltip(
            `<strong>#${i + 1} ${escapeHtml(st.flag)} ${escapeHtml(st.placeName)}</strong><br/>${phaseLabel} ‧ ${escapeHtml(formatTaiwanDateTime(st.timestampMs, true))}`,
            { className: 'fp-leaflet-tooltip', direction: 'top' }
          );
          marker.on('click', () => {
            const card = document.querySelector(`.fp-timeline-card[data-stop-idx="${i}"]`);
            if (card) {
              document.querySelectorAll('.fp-timeline-card.is-active').forEach((el) => el.classList.remove('is-active'));
              card.classList.add('is-active');
              card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
          });
          marker.addTo(this.authorOverlayLayer);
          this.authorMarkerByIdx.set(i, marker);
        }

        requestAnimationFrame(() => {
          if (this.authorMap) {
            this.authorMap.invalidateSize(true);
            this._fitAuthorMap('world');
          }
        });
        setTimeout(() => {
          if (this.authorMap) {
            this.authorMap.invalidateSize(true);
            this._fitAuthorMap('world');
          }
        }, 280);
      } catch (err) {
        console.warn('[ForeignPulse] Author map failed:', err);
      }
    }

    _fitAuthorMap(scope) {
      if (!this.authorMap || !global.L || !this.activeAuthorData) return;
      const stops = this.activeAuthorData.stops || [];
      if (scope === 'taiwan') {
        const twStops = stops.filter((s) => s.isTaiwan);
        if (twStops.length > 1) {
          const bounds = global.L.latLngBounds(twStops.map((s) => [s.lat, s.lon]));
          this.authorMap.flyToBounds(bounds.pad(0.35), { maxZoom: 11, duration: 0.8 });
        } else if (twStops.length === 1) {
          this.authorMap.flyTo([twStops[0].lat, twStops[0].lon], 10, { duration: 0.8 });
        } else {
          this.authorMap.flyTo([23.75, 120.95], 7.4, { duration: 0.8 });
        }
        return;
      }

      if (stops.length > 1) {
        const bounds = global.L.latLngBounds(stops.map((s) => [s.lat, s.lon]));
        this.authorMap.flyToBounds(bounds.pad(0.28), { maxZoom: 8, duration: 0.8 });
      } else if (stops.length === 1) {
        this.authorMap.flyTo([stops[0].lat, stops[0].lon], 6, { duration: 0.8 });
      } else {
        this.authorMap.flyTo([23.8, 121.0], 3, { duration: 0.7 });
      }
    }

    _focusAuthorStop(idx) {
      if (!this.authorMap || !this.activeAuthorData) return;
      const st = this.activeAuthorData.stops[idx];
      if (!st) return;
      this.authorMap.flyTo([st.lat, st.lon], st.isTaiwan ? 11 : 7, { duration: 0.75 });
      const mk = this.authorMarkerByIdx.get(idx);
      if (mk && typeof mk.openTooltip === 'function') mk.openTooltip();
      document.querySelectorAll('.fp-timeline-card.is-active').forEach((el) => el.classList.remove('is-active'));
      const card = document.querySelector(`.fp-timeline-card[data-stop-idx="${idx}"]`);
      if (card) card.classList.add('is-active');
    }

    _renderAuthorTimelineArea() {
      const wrap = document.getElementById('fpAuthorTimelineContainer');
      const data = this.activeAuthorData;
      if (!wrap || !data) return;

      document.getElementById('fpAuthorTabTimeline')?.classList.toggle('active', this.activeAuthorSubTab === 'timeline');
      document.getElementById('fpAuthorTabAll')?.classList.toggle('active', this.activeAuthorSubTab === 'all');

      if (this.activeAuthorSubTab === 'timeline') {
        if (data.stops.length === 0) {
          wrap.innerHTML = `<div class="fp-honest-note">該作者近期公開貼文中僅偵測到極少數地名，建議切換至「📝 完整近期公開貼文」分頁瀏覽所有動態。</div>`;
          return;
        }
        wrap.innerHTML = data.stops.map((st, idx) => {
          const phaseTag = st.phase === 'taiwan' ? '🟠 台灣境內' : (st.phase === 'after' ? '🟢 離台後' : '🔵 來台前');
          const trBoxId = `fpAuthorStopZh_${idx}`;
          return `
            <article class="fp-timeline-card phase-${st.phase} fp-focusable" tabindex="0" data-fp-action="author-fly-stop" data-stop-idx="${idx}">
              <div class="fp-timeline-head">
                <span class="fp-timeline-place">#${idx + 1} ${escapeHtml(st.flag)} ${escapeHtml(st.placeName)} <span style="font-size:0.74rem;color:var(--text-muted);font-weight:600;">(${phaseTag})</span></span>
                <span class="fp-timeline-date">${escapeHtml(formatTaiwanDateTime(st.timestampMs))}</span>
              </div>
              <div class="fp-text-orig">${escapeHtml(st.text)}</div>
              <div id="${trBoxId}">${st.textZh ? `<div class="fp-text-zh-box" style="margin-top:6px;"><div class="fp-text-label"><span>🇹🇼 繁體中文（台灣）翻譯</span></div><div>${escapeHtml(st.textZh)}</div></div>` : ''}</div>
              ${st.images.length > 0 ? `
                <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap;">
                  ${st.images.slice(0, 3).map((im) => `<img src="${escapeHtml(resolveImageUrl(im.thumb || im.url, false))}" alt="" referrerpolicy="no-referrer" loading="lazy" style="width:84px;height:62px;object-fit:cover;border-radius:7px;" onerror="this.onerror=null;this.src='${PLACEHOLDER_SVG}';" />`).join('')}
                </div>
              ` : ''}
              <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">
                ${!st.textZh ? `<button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="translate-inline" data-target-id="${trBoxId}" data-src-lang="${escapeHtml(st.lang)}" data-raw-text="${escapeHtml(st.text)}">✨ 即時翻譯繁中</button>` : ''}
                ${st.url ? `<a class="fp-btn fp-btn-sm fp-focusable" tabindex="0" href="${escapeHtml(st.url)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">↗ 原貼文</a>` : ''}
              </div>
            </article>
          `;
        }).join('');
      } else {
        const posts = data.allPosts || [];
        if (posts.length === 0) {
          wrap.innerHTML = `<div class="fp-honest-note">該作者目前無公開可讀貼文。</div>`;
          return;
        }
        wrap.innerHTML = posts.slice(0, 30).map((p, idx) => {
          const trBoxId = `fpAuthorAllZh_${idx}`;
          return `
            <article class="fp-timeline-card" style="cursor:default;border-left-color:var(--fp-accent);">
              <div class="fp-timeline-head">
                <span class="fp-timeline-place">${p.place ? `${escapeHtml(p.place.flag)} ${escapeHtml(p.place.name)}` : '📝 公開動態'}</span>
                <span class="fp-timeline-date">${escapeHtml(formatTaiwanDateTime(p.timestampMs))}</span>
              </div>
              <div class="fp-text-orig">${escapeHtml(p.text)}</div>
              <div id="${trBoxId}">${p.textZh ? `<div class="fp-text-zh-box" style="margin-top:6px;"><div class="fp-text-label"><span>🇹🇼 繁體中文（台灣）翻譯</span></div><div>${escapeHtml(p.textZh)}</div></div>` : ''}</div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">
                ${!p.textZh ? `<button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="translate-inline" data-target-id="${trBoxId}" data-src-lang="${escapeHtml(p.lang || 'auto')}" data-raw-text="${escapeHtml(p.text)}">✨ 即時翻譯繁中</button>` : ''}
                ${p.url ? `<a class="fp-btn fp-btn-sm fp-focusable" tabindex="0" href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer">↗ 原貼文</a>` : ''}
              </div>
            </article>
          `;
        }).join('');
      }
    }

    /* --------------------------------------------------------------------------
     * 十四、彈窗 2：#fpSpotModal 台灣景點全維度即時資訊與評論窗
     * -------------------------------------------------------------------------- */
    async openSpotModal(spotId) {
      const spot = SPOTS_BY_ID.get(spotId);
      if (!spot) return;
      triggerHapticFeedback();

      const st = this.spotStatsMap.get(spotId) || { spot, postCount: 0, photoCount: 0, heatLabel: '景點待機', posts: [] };
      const titleEl = document.getElementById('fpSpotModalTitle');
      const subEl = document.getElementById('fpSpotModalSubtitle');
      const bodyEl = document.getElementById('fpSpotModalBody');
      if (!bodyEl) return;

      if (titleEl) titleEl.textContent = `📍 ${spot.name} (${spot.en})`;
      if (subEl) subEl.textContent = `${spot.city} ‧ ${REGION_META[spot.region]?.label || ''} ‧ 座標 ${spot.lat.toFixed(4)}, ${spot.lon.toFixed(4)}`;

      // 1. 站內 4K 即時實況鏡頭配對
      const matchedCams = findMatchingCamerasForSpot(spot, 4);
      // 2. 匯率快速參考 (讀取 window.travelToolkitService?.rates)
      const fxHtml = this._buildTwdFxSummaryHtml();
      // 3. 8 大社群即時打卡直達矩陣
      const qZh = encodeURIComponent(spot.name);
      const qEn = encodeURIComponent(`${spot.en} Taiwan`);
      const qTag = encodeURIComponent(spot.name.replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, ''));
      const socialLinks = [
        { icon: '🗺️', name: 'Google 地圖最新評論', url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${spot.name} ${spot.en}`)}` },
        { icon: '📸', name: 'Instagram 地點標籤', url: `https://www.instagram.com/explore/tags/${qTag}/` },
        { icon: '🧵', name: 'Threads 最新討論', url: `https://www.threads.net/search?q=${qZh}` },
        { icon: '📘', name: 'Facebook 打卡動態', url: `https://www.facebook.com/search/posts/?q=${qZh}` },
        { icon: '🎵', name: 'TikTok 現場實拍', url: `https://www.tiktok.com/search?q=${qEn}` },
        { icon: '🦉', name: 'TripAdvisor 評價', url: `https://www.tripadvisor.com/Search?q=${qEn}` },
        { icon: '🇰🇷', name: 'Naver 韓文遊記', url: `https://search.naver.com/search.naver?where=view&query=${encodeURIComponent('대만 ' + spot.en)}` },
        { icon: '📕', name: '小紅書攻略', url: `https://www.xiaohongshu.com/search_result?keyword=${qZh}` }
      ];

      bodyEl.innerHTML = `
        <div class="fp-spot-meta-grid">
          <div class="fp-info-tile">
            <div class="fp-info-tile-label">🌤️ 景點即時天氣 (Open-Meteo)</div>
            <div class="fp-info-tile-val" id="fpSpotWeatherBox">⏳ 載入當地天氣中...</div>
          </div>
          <div class="fp-info-tile">
            <div class="fp-info-tile-label">💱 旅人新台幣匯率速查</div>
            <div class="fp-info-tile-val" style="font-size:0.8rem;">${fxHtml}</div>
          </div>
          <div class="fp-info-tile">
            <div class="fp-info-tile-label">🔥 即時社群活躍度</div>
            <div class="fp-info-tile-val">${escapeHtml(st.heatLabel)}（${st.postCount} 則動態）</div>
            <div style="margin-top:6px;">
              <button type="button" class="fp-btn fp-btn-sm fp-btn-warm fp-focusable" tabindex="0" data-fp-action="filter-by-spot" data-spot-id="${escapeHtml(spot.id)}">
                🔍 只看此景點動態牆
              </button>
            </div>
          </div>
        </div>

        <div class="fp-section-card">
          <div class="fp-section-card-head">
            <div class="fp-section-card-title">📹 站內 4K 即時實況鏡頭（點擊直接開啟現場畫面）</div>
            <span class="fp-panel-sub">自動比對站內鏡頭庫 15km 內實況</span>
          </div>
          ${matchedCams.length > 0 ? `
            <div class="fp-cam-grid">
              ${matchedCams.map(({ cam, distKm }) => `
                <button type="button" class="fp-cam-btn fp-focusable" tabindex="0" data-fp-action="open-cam" data-cam-id="${escapeHtml(cam.id)}">
                  <div style="min-width:0;">
                    <div style="font-weight:800;font-size:0.83rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">📹 ${escapeHtml(cam.name)}</div>
                    <div style="font-size:0.72rem;color:var(--text-muted);">${distKm !== null ? `距景點約 ${distKm.toFixed(1)} 公里` : escapeHtml(cam.district || spot.city)}</div>
                  </div>
                  <span style="font-size:0.74rem;font-weight:800;color:var(--fp-accent);flex-shrink:0;">開啟實況 ↗</span>
                </button>
              `).join('')}
            </div>
          ` : `<div class="fp-honest-note">此景點 15 公里內暫無對應之站內公開鏡頭，建議使用下方 Wikimedia 實拍與社群直達檢視現場。</div>`}
        </div>

        <div class="fp-section-card">
          <div class="fp-section-card-head">
            <div class="fp-section-card-title">📸 Wikimedia 景點實拍圖庫 &amp; Wikivoyage 國際指南</div>
          </div>
          <div id="fpSpotWikiArea"><div class="fp-honest-note">⏳ 正在拉取 Wikimedia Commons 實拍照片與 Wikivoyage 國際旅人指南...</div></div>
        </div>

        <div class="fp-section-card">
          <div class="fp-section-card-head">
            <div class="fp-section-card-title">⭐ Google 地圖外國人最新評論（BYOK）</div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="open-byok">🔑 設定 API 金鑰</button>
              <a class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" href="${escapeHtml(socialLinks[0].url)}" target="_blank" rel="noopener noreferrer">🗺️ 直達 Google 地圖評論</a>
            </div>
          </div>
          <div id="fpSpotGoogleArea"><div class="fp-honest-note">⏳ 正在檢查 Google Places 金鑰狀態...</div></div>
        </div>

        <div class="fp-section-card">
          <div class="fp-section-card-head">
            <div class="fp-section-card-title">🧭 全社群即時打卡直達矩陣</div>
            <span class="fp-panel-sub">一鍵開啟全球 8 大平台該景點最新現場動態</span>
          </div>
          <div class="fp-social-matrix">
            ${socialLinks.map((lk) => `
              <a class="fp-social-link fp-focusable" tabindex="0" href="${escapeHtml(lk.url)}" target="_blank" rel="noopener noreferrer">
                <span>${lk.icon}</span><span>${escapeHtml(lk.name)}</span>
              </a>
            `).join('')}
          </div>
        </div>

        <div class="fp-section-card">
          <div class="fp-section-card-head">
            <div class="fp-section-card-title">💬 本站聚合此景點即時外國人動態 (${st.posts.length})</div>
          </div>
          ${st.posts.length > 0 ? `
            <div class="fp-timeline-list">
              ${st.posts.slice(0, 8).map((p, idx) => {
                const trId = `fpSpotPostZh_${idx}`;
                return `
                  <div class="fp-review-card">
                    <div class="fp-timeline-head">
                      <span style="font-weight:800;font-size:0.84rem;">${p.flag} ${escapeHtml(p.author.name)} <span class="fp-platform-badge ${p.platformCss}">${p.platformIcon} ${escapeHtml(p.platformLabel)}</span></span>
                      <span class="fp-timeline-date">${escapeHtml(formatRelativeTime(p.timestampMs))}</span>
                    </div>
                    <div class="fp-text-orig" style="margin-top:4px;">${escapeHtml(p.text)}</div>
                    <div id="${trId}">${p.textZh ? `<div class="fp-text-zh-box" style="margin-top:6px;">${escapeHtml(p.textZh)}</div>` : ''}</div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">
                      ${!p.textZh ? `<button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="translate-inline" data-target-id="${trId}" data-src-lang="${escapeHtml(p.lang)}" data-raw-text="${escapeHtml(p.text)}">✨ 翻譯繁中</button>` : ''}
                      ${p.author.trackable ? `<button type="button" class="fp-btn fp-btn-sm fp-btn-footprint fp-focusable" tabindex="0" data-fp-action="open-author" data-post-id="${escapeHtml(p.id)}">🌍 世界動向</button>` : ''}
                      ${p.url ? `<a class="fp-btn fp-btn-sm fp-focusable" tabindex="0" href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer">↗ 原貼文</a>` : ''}
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          ` : `<div class="fp-honest-note">本輪聚合貼文中暫無直接提及此景點的貼文，您可使用上方「全社群即時打卡直達矩陣」即時瀏覽。</div>`}
        </div>
      `;

      this._openModal('fpSpotModal');

      // 平行非同步載入：天氣、Wikimedia & Wikivoyage、Google Places BYOK
      this._hydrateSpotAsyncPanels(spot);
    }

    _buildTwdFxSummaryHtml() {
      const rates = global.travelToolkitService && global.travelToolkitService.rates;
      if (rates && typeof rates === 'object') {
        const parts = [];
        if (rates.JPY) parts.push(`🇯🇵 ¥${Math.round(rates.JPY * 100)}`);
        if (rates.KRW) parts.push(`🇰🇷 ₩${Math.round(rates.KRW * 100)}`);
        if (rates.USD) parts.push(`🇺🇸 $${(rates.USD * 100).toFixed(2)}`);
        if (rates.THB) parts.push(`🇹🇭 ฿${Math.round(rates.THB * 100)}`);
        if (parts.length > 0) {
          return `<span class="fp-tabular">NT$100 ≈ ${parts.join(' ‧ ')}</span>`;
        }
      }
      return '<span style="color:var(--text-muted);font-weight:600;">切換至世界實況分頁開啟旅遊百寶箱即可同步即時匯率</span>';
    }

    async _hydrateSpotAsyncPanels(spot) {
      const byok = loadByokKeys();
      const [weatherRes, wikiRes, googleRes] = await Promise.allSettled([
        fetchSpotWeather(spot),
        fetchSpotWikimediaAndGuide(spot),
        fetchSpotGoogleReviews(spot, byok.googlePlacesKey)
      ]);

      // 天氣
      const wBox = document.getElementById('fpSpotWeatherBox');
      if (wBox) {
        if (weatherRes.status === 'fulfilled' && weatherRes.value) {
          const w = weatherRes.value;
          wBox.innerHTML = `<span class="fp-tabular">${w.icon} ${w.temp}°C</span> <span style="font-size:0.78rem;font-weight:600;color:var(--text-muted);">${escapeHtml(w.label)} ‧ 濕度 ${w.humidity}%${w.rainProb !== null ? ` ‧ 降雨 ${w.rainProb}%` : ''}</span>`;
        } else {
          wBox.innerHTML = `<a href="https://www.cwa.gov.tw/V8/C/" target="_blank" rel="noopener noreferrer" style="color:var(--fp-accent);font-size:0.82rem;">前往中央氣象署查即時天氣 ↗</a>`;
        }
      }

      // Wikimedia & Wikivoyage
      const wikiBox = document.getElementById('fpSpotWikiArea');
      if (wikiBox) {
        const wData = wikiRes.status === 'fulfilled' ? wikiRes.value : { photos: [], guideText: '' };
        this._currentSpotWikiPhotos = wData.photos || [];
        const galleryHtml = wData.photos && wData.photos.length > 0
          ? `<div class="fp-wiki-gallery">${wData.photos.slice(0, 8).map((ph, idx) => `
              <button type="button" class="fp-wiki-img-btn fp-focusable" tabindex="0" data-fp-action="open-wiki-photo" data-photo-idx="${idx}" title="${escapeHtml(ph.title)}">
                <img src="${escapeHtml(ph.thumb || ph.url)}" alt="${escapeHtml(ph.title)}" referrerpolicy="no-referrer" loading="lazy" onerror="this.onerror=null;this.src='${PLACEHOLDER_SVG}';" />
              </button>
            `).join('')}</div>`
          : '<div class="fp-honest-note">周邊 2.5 公里內暫無 Wikimedia Commons 授權實拍照片。</div>';

        const guideHtml = wData.guideText
          ? `<div class="fp-review-card">
              <div class="fp-timeline-head">
                <span style="font-weight:800;font-size:0.84rem;">📖 Wikivoyage 國際英文旅遊指南：${escapeHtml(wData.guideTitle)}</span>
                ${wData.guideUrl ? `<a href="${escapeHtml(wData.guideUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--fp-accent);font-size:0.76rem;">完整指南 ↗</a>` : ''}
              </div>
              <div class="fp-text-orig" style="margin-top:4px;">${escapeHtml(wData.guideText)}</div>
              <div id="fpSpotGuideZh"></div>
              <div style="margin-top:8px;">
                <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="translate-inline"
                  data-target-id="fpSpotGuideZh" data-src-lang="en" data-raw-text="${escapeHtml(wData.guideText)}">✨ 翻譯國際指南成繁體中文</button>
              </div>
            </div>`
          : '';

        const tyInfo = wData.taoyuanOpenData
          ? `<div class="fp-review-card">
              <div class="fp-timeline-head"><span style="font-weight:800;font-size:0.84rem;">🏛️ 桃園觀光導覽官方資訊：${escapeHtml(wData.taoyuanOpenData.name || spot.name)}</span></div>
              ${wData.taoyuanOpenData.address ? `<div style="font-size:0.78rem;color:var(--text-secondary);">📍 地址：${escapeHtml(wData.taoyuanOpenData.address)}</div>` : ''}
              ${wData.taoyuanOpenData.openTime ? `<div style="font-size:0.78rem;color:var(--text-secondary);">🕒 開放時間：${escapeHtml(wData.taoyuanOpenData.openTime)}</div>` : ''}
              ${wData.taoyuanOpenData.description ? `<div style="font-size:0.78rem;color:var(--text-muted);margin-top:4px;">${escapeHtml(wData.taoyuanOpenData.description)}</div>` : ''}
            </div>`
          : '';

        wikiBox.innerHTML = galleryHtml + guideHtml + tyInfo;
      }

      // Google Places BYOK 評論
      const gBox = document.getElementById('fpSpotGoogleArea');
      if (gBox) {
        const gData = googleRes.status === 'fulfilled' ? googleRes.value : { error: '查詢失敗' };
        if (gData.needsKey) {
          gBox.innerHTML = `
            <div class="fp-honest-note">
              🔑 尚未設定 Google Places API (New) 金鑰。Google Cloud 提供每月免費額度（約數千次景點評論查詢），金鑰僅安全保存在您的本機瀏覽器中。未設定前您仍可點擊上方「🗺️ 直達 Google 地圖評論」立即查看所有最新外國旅客留言！
            </div>
          `;
        } else if (gData.error) {
          gBox.innerHTML = `<div class="fp-honest-note" style="border-color:rgba(245,158,11,0.45);">⚠️ ${escapeHtml(gData.error)}</div>`;
        } else {
          const starsStr = gData.rating ? '★'.repeat(Math.round(gData.rating)) + '☆'.repeat(5 - Math.round(gData.rating)) : '';
          const openPill = gData.openNow === true
            ? '<span class="fp-status-pill is-on">● 目前營業開放中</span>'
            : (gData.openNow === false ? '<span class="fp-status-pill is-off">○ 目前非開放時段</span>' : '');
          const gPhotosHtml = Array.isArray(gData.photos) && gData.photos.length > 0
            ? `<div class="fp-wiki-gallery" style="margin-bottom:10px;">${gData.photos.slice(0, 4).map((pu) => `
                <div class="fp-wiki-img-btn" style="cursor:default;"><img src="${escapeHtml(pu)}" alt="${escapeHtml(spot.name)}" referrerpolicy="no-referrer" loading="lazy" onerror="this.onerror=null;this.src='${PLACEHOLDER_SVG}';" /></div>
              `).join('')}</div>`
            : '';
          gBox.innerHTML = `
            <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap;">
              <span class="fp-stars">${starsStr}</span>
              <strong class="fp-tabular" style="font-size:1.05rem;">${gData.rating ? gData.rating.toFixed(1) : '--'}</strong>
              <span style="font-size:0.78rem;color:var(--text-muted);">共 ${(gData.userRatingCount || 0).toLocaleString()} 則 Google 評價</span>
              ${openPill}
            </div>
            ${gData.address ? `<div style="font-size:0.76rem;color:var(--text-muted);margin-bottom:8px;">📍 ${escapeHtml(gData.address)}</div>` : ''}
            ${gPhotosHtml}
            ${(gData.reviews || []).map((r, idx) => {
              const rTrId = `fpGRevZh_${idx}`;
              return `
                <div class="fp-review-card">
                  <div class="fp-timeline-head">
                    <span style="font-weight:800;font-size:0.83rem;">${escapeHtml(r.author)} <span class="fp-stars">${'★'.repeat(Math.min(5, Math.max(0, Math.round(r.rating))))}</span></span>
                    <span class="fp-timeline-date">${escapeHtml(r.relativeTime)}</span>
                  </div>
                  ${r.textZh ? `<div class="fp-text-zh-box" style="margin-top:6px;"><div class="fp-text-label"><span>🇹🇼 繁體中文（台灣）翻譯</span></div><div>${escapeHtml(r.textZh)}</div></div>` : ''}
                  <div class="fp-text-orig" style="margin-top:4px;">${escapeHtml(r.text)}</div>
                  <div id="${rTrId}"></div>
                  ${r.text && !r.textZh && !isLikelyTraditionalChinese(r.text) ? `
                    <div style="margin-top:7px;">
                      <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="translate-inline"
                        data-target-id="${rTrId}" data-src-lang="${escapeHtml(r.lang || 'auto')}" data-raw-text="${escapeHtml(r.text)}">✨ 翻譯評論成繁中</button>
                    </div>
                  ` : ''}
                </div>
              `;
            }).join('')}
          `;
        }
      }
    }

    /* --------------------------------------------------------------------------
     * 十五、彈窗 3：#fpPhotoModal 高畫質照片燈箱
     * -------------------------------------------------------------------------- */
    openPhotoModal(items, startIndex, meta) {
      if (!Array.isArray(items) || items.length === 0) return;
      this.photoModalItems = items;
      this.photoModalIndex = Math.max(0, Math.min(items.length - 1, startIndex || 0));
      this.photoModalMeta = meta || {};
      this._renderPhotoModalSlide();
      this._openModal('fpPhotoModal');
    }

    _stepPhotoModal(delta) {
      if (this.photoModalItems.length <= 1) return;
      this.photoModalIndex = (this.photoModalIndex + delta + this.photoModalItems.length) % this.photoModalItems.length;
      this._renderPhotoModalSlide();
    }

    _renderPhotoModalSlide() {
      const titleEl = document.getElementById('fpPhotoModalTitle');
      const subEl = document.getElementById('fpPhotoModalSubtitle');
      const bodyEl = document.getElementById('fpPhotoModalBody');
      if (!bodyEl) return;

      const cur = this.photoModalItems[this.photoModalIndex];
      const total = this.photoModalItems.length;
      const meta = this.photoModalMeta || {};

      if (titleEl) titleEl.textContent = `🖼️ ${meta.authorName || '旅人現場實拍'} (${this.photoModalIndex + 1} / ${total})`;
      if (subEl) subEl.textContent = cur.alt || cur.title || '高畫質實拍影像';

      const imgSrc = resolveImageUrl(cur.url || cur.thumb, false);
      const proxyFallback = isLocalNode ? resolveImageUrl(cur.url || cur.thumb, true) : '';

      bodyEl.innerHTML = `
        <div class="fp-photo-stage">
          <button type="button" class="fp-photo-nav prev fp-focusable" tabindex="0" data-fp-action="photo-prev" aria-label="上一張" ${total <= 1 ? 'hidden' : ''}>&#8249;</button>
          <img src="${escapeHtml(imgSrc)}" alt="${escapeHtml(cur.alt || cur.title || '')}" referrerpolicy="no-referrer"
            data-proxy-url="${escapeHtml(proxyFallback)}"
            onerror="if(this.dataset.proxyUrl && !this.dataset.retried){this.dataset.retried='1';this.src=this.dataset.proxyUrl;}else{this.onerror=null;this.src='${PLACEHOLDER_SVG}';}" />
          <button type="button" class="fp-photo-nav next fp-focusable" tabindex="0" data-fp-action="photo-next" aria-label="下一張" ${total <= 1 ? 'hidden' : ''}>&#8250;</button>
        </div>
        ${meta.caption ? `<div class="fp-photo-caption">${escapeHtml(meta.caption)}</div>` : ''}
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${Array.isArray(meta.spots) ? meta.spots.map((s) => `<button type="button" class="fp-spot-chip fp-focusable" tabindex="0" data-fp-action="open-spot" data-spot-id="${escapeHtml(s.id)}">📍 ${escapeHtml(s.name)}</button>`).join('') : ''}
          </div>
          <div style="display:flex;gap:6px;">
            ${cur.url ? `<a class="fp-btn fp-btn-sm fp-focusable" tabindex="0" href="${escapeHtml(cur.url)}" target="_blank" rel="noopener noreferrer">🔍 開啟原圖</a>` : ''}
            ${meta.url ? `<a class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" href="${escapeHtml(meta.url)}" target="_blank" rel="noopener noreferrer">↗ 查看原貼文</a>` : ''}
          </div>
        </div>
      `;
    }

    /* --------------------------------------------------------------------------
     * 十六、彈窗 4：#fpByokModal 金鑰設定與免金鑰社群貼文預覽器
     * -------------------------------------------------------------------------- */
    openByokModal() {
      const bodyEl = document.getElementById('fpByokModalBody');
      if (!bodyEl) return;
      const keys = loadByokKeys();

      bodyEl.innerHTML = `
        <div class="fp-section-card">
          <div class="fp-section-card-head">
            <div class="fp-section-card-title">🔗 免金鑰社群貼文預覽器 (Tokenless oEmbed)</div>
            <span class="fp-status-pill is-on">無須金鑰即可使用</span>
          </div>
          <p class="fp-form-help" style="margin-bottom:10px;">
            貼入任一公開 Instagram、Threads、Facebook、TikTok、Bluesky 或 YouTube 台灣旅遊貼文網址，即時擷取作者、縮圖與標題並支援一鍵繁體中文翻譯。
          </p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <input type="url" id="fpOembedUrlInput" class="fp-input fp-focusable" tabindex="0" style="flex:1 1 260px;"
              placeholder="貼上 https://www.tiktok.com/... 或 Instagram / Threads / Facebook 貼文網址" />
            <button type="button" id="fpBtnRunOembed" class="fp-btn fp-btn-primary fp-focusable" tabindex="0" data-fp-action="run-oembed">🔍 預覽貼文</button>
          </div>
          <div id="fpOembedResultArea"></div>
        </div>

        <div class="fp-section-card">
          <div class="fp-section-card-head">
            <div class="fp-section-card-title">🔐 進階 BYOK 金鑰設定（僅儲存於本機瀏覽器）</div>
            <span class="fp-panel-sub">絕不上傳至任何第三方伺服器</span>
          </div>

          <div class="fp-form-group">
            <label class="fp-form-label" for="fpKeyGooglePlaces">
              <span>🗺️ Google Places API (New) Key</span>
              <span class="fp-status-pill ${keys.googlePlacesKey ? 'is-on' : 'is-off'}">${keys.googlePlacesKey ? '● 已啟用' : '○ 未設定'}</span>
            </label>
            <input type="password" id="fpKeyGooglePlaces" class="fp-input fp-focusable" tabindex="0" autocomplete="off"
              value="${escapeHtml(keys.googlePlacesKey)}" placeholder="AIzaSy..." />
            <div class="fp-form-help">啟用後可直接在每個台灣景點詳情窗即時顯示 Google 星等、總評論數與外國旅客最新 5 則雙語評論（Google Cloud 每月提供免費試用額度）。</div>
          </div>

          <div class="fp-form-group">
            <label class="fp-form-label" for="fpKeyDeepl">
              <span>🌐 DeepL API Free Key</span>
              <span class="fp-status-pill ${keys.deeplKey ? 'is-on' : 'is-off'}">${keys.deeplKey ? '● 已啟用' : '○ 未設定'}</span>
            </label>
            <input type="password" id="fpKeyDeepl" class="fp-input fp-focusable" tabindex="0" autocomplete="off"
              value="${escapeHtml(keys.deeplKey)}" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx:fx" />
            <div class="fp-form-help">本機 Node 模式下優先採用 DeepL 高品質自然翻譯（免費方案每月 50 萬字）；未設定時系統會自動使用內建多層免費翻譯引擎。</div>
          </div>

          <div class="fp-form-group">
            <label class="fp-form-label" for="fpKeyNaverId">
              <span>🇰🇷 Naver Blog API Client ID / Secret（選填）</span>
              <span class="fp-status-pill ${keys.naverClientId && keys.naverClientSecret ? 'is-on' : 'is-off'}">${keys.naverClientId && keys.naverClientSecret ? '● 已啟用' : '○ 未設定'}</span>
            </label>
            <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;">
              <input type="text" id="fpKeyNaverId" class="fp-input fp-focusable" tabindex="0" autocomplete="off"
                value="${escapeHtml(keys.naverClientId)}" placeholder="Naver Client ID" />
              <input type="password" id="fpKeyNaverSecret" class="fp-input fp-focusable" tabindex="0" autocomplete="off"
                value="${escapeHtml(keys.naverClientSecret)}" placeholder="Naver Client Secret" />
            </div>
            <div class="fp-form-help">選填項目，供本機 Node 模式進階擴充韓國 Naver Blog 台灣最新遊記搜尋。</div>
          </div>

          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;">
            <button type="button" class="fp-btn fp-btn-primary fp-focusable" tabindex="0" data-fp-action="save-byok">💾 儲存至本機瀏覽器</button>
            <button type="button" class="fp-btn fp-focusable" tabindex="0" data-fp-action="clear-byok">🗑️ 清除全部金鑰</button>
          </div>
        </div>
      `;

      this._openModal('fpByokModal');
    }

    _handleSaveByok() {
      const keys = {
        googlePlacesKey: document.getElementById('fpKeyGooglePlaces')?.value || '',
        deeplKey: document.getElementById('fpKeyDeepl')?.value || '',
        naverClientId: document.getElementById('fpKeyNaverId')?.value || '',
        naverClientSecret: document.getElementById('fpKeyNaverSecret')?.value || ''
      };
      saveByokKeys(keys);
      showToastMsg('已安全儲存進階 API 金鑰至本機瀏覽器', 'success');
      this.openByokModal();
    }

    _handleClearByok() {
      saveByokKeys({ googlePlacesKey: '', deeplKey: '', naverClientId: '', naverClientSecret: '' });
      showToastMsg('已清除全部本機儲存的 API 金鑰', 'info');
      this.openByokModal();
    }

    async _handleRunOembed() {
      const inp = document.getElementById('fpOembedUrlInput');
      const out = document.getElementById('fpOembedResultArea');
      const btn = document.getElementById('fpBtnRunOembed');
      if (!inp || !out) return;
      const rawUrl = inp.value.trim();
      if (!rawUrl) {
        out.innerHTML = `<div class="fp-honest-note" style="margin-top:10px;">請先貼上公開社群貼文網址。</div>`;
        return;
      }
      if (btn) { btn.disabled = true; btn.textContent = '⏳ 解析中...'; }
      out.innerHTML = `<div class="fp-honest-note" style="margin-top:10px;">⏳ 正在擷取公開貼文摘要與縮圖...</div>`;

      const res = await fetchTokenlessOembed(rawUrl);
      if (btn) { btn.disabled = false; btn.textContent = '🔍 預覽貼文'; }

      if (res.error) {
        out.innerHTML = `<div class="fp-honest-note" style="margin-top:10px;border-color:rgba(245,158,11,0.5);">⚠️ ${escapeHtml(res.error)}</div>`;
        return;
      }

      const trTargetId = 'fpOembedTitleZh';
      out.innerHTML = `
        <div class="fp-oembed-preview">
          ${res.thumbnail ? `<img src="${escapeHtml(resolveImageUrl(res.thumbnail, false))}" alt="${escapeHtml(res.title)}" referrerpolicy="no-referrer" onerror="this.style.display='none';" />` : ''}
          <div style="flex:1;min-width:0;">
            <div style="font-size:0.74rem;font-weight:700;color:var(--fp-accent);margin-bottom:4px;">${escapeHtml(res.provider)} ${res.author ? `‧ ${escapeHtml(res.author)}` : ''}</div>
            <div style="font-size:0.86rem;line-height:1.5;color:var(--text-main);word-break:break-word;">${escapeHtml(res.title || '(無標題)')}</div>
            <div id="${trTargetId}"></div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;">
              ${res.title && !res.limited && !isLikelyTraditionalChinese(res.title) ? `
                <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="translate-inline"
                  data-target-id="${trTargetId}" data-src-lang="auto" data-raw-text="${escapeHtml(res.title)}">✨ 翻譯標題成繁體中文</button>
              ` : ''}
              <a class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" href="${escapeHtml(res.url)}" target="_blank" rel="noopener noreferrer">↗ 開啟原始貼文</a>
            </div>
          </div>
        </div>
      `;
    }
  }

  function extractPostsArray(data) {
    if (!data) return [];
    if (Array.isArray(data)) return data;
    if (Array.isArray(data.posts)) return data.posts;
    if (Array.isArray(data.items)) return data.items;
    if (Array.isArray(data.feed)) return data.feed;
    if (Array.isArray(data.data)) return data.data;
    return [];
  }

  /* --------------------------------------------------------------------------
   * 十七、匯出全域單例 window.ForeignPulseApp 並處理延遲掛載旗標
   * -------------------------------------------------------------------------- */
  const controller = new ForeignPulseController();
  global.ForeignPulseApp = {
    mount: () => controller.mount(),
    unmount: () => controller.unmount(),
    closeActiveModal: () => controller.closeActiveModal(),
    refresh: () => controller.loadFeed(true),
    openSpotModal: (spotId) => controller.openSpotModal(spotId),
    openByokModal: () => controller.openByokModal(),
    translateText,
    _controller: controller
  };

  if (global._pendingForeignPulseMount) {
    global._pendingForeignPulseMount = false;
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => global.ForeignPulseApp.mount(), { once: true });
    } else {
      global.ForeignPulseApp.mount();
    }
  }
})(window);
