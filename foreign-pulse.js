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
    displayMode: 'fp_display_mode_v1',
    bookmarks: 'fp_bookmarks_v1',
    connectDismissed: 'fp_connect_dismissed_v1'
  };

  function simpleHash(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function loadBookmarksSet() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.bookmarks);
      const arr = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(arr) ? arr.slice(0, 120) : []);
    } catch (_) {
      return new Set();
    }
  }

  function saveBookmarksSet(setObj) {
    try {
      localStorage.setItem(STORAGE_KEYS.bookmarks, JSON.stringify(Array.from(setObj).slice(0, 120)));
    } catch (_) {}
  }

  const SCENARIO_PRESETS = [
    { id: 'hot-photos',  icon: '🔥', label: '今日必看實拍', desc: '高熱度現場照片' },
    { id: 'forums-new',  icon: '💬', label: '各國論壇遊記', desc: '日港韓泰越歐美' },
    { id: 'jp-food',     icon: '🇯🇵', label: '日客吃什麼',   desc: '日本旅人美食清單' },
    { id: 'kr-hot',      icon: '🇰🇷', label: '韓客最新動向', desc: '韓國旅人打卡' },
    { id: 'arrivals',    icon: '✈️', label: '剛落地旅客',   desc: '航班與機捷湧入' },
    { id: 'stay-hot',    icon: '🏨', label: '熱門住宿口碑', desc: '飯店民宿真實評' },
    { id: 'trackable',   icon: '🌍', label: '追蹤世界航跡', desc: '含跨國足跡作者' }
  ];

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

  function showToastMsg(msg, type, durationMs) {
    if (typeof global.showToast === 'function') {
      try { global.showToast(msg, type || 'info', durationMs || 3200); return; } catch (_) {}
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
    const rawDiffSec = Math.floor((Date.now() - tsMs) / 1000);
    if (rawDiffSec < -300) return formatTaiwanDateTime(tsMs, false);
    const diffSec = Math.max(0, rawDiffSec);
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
    forum:    { id: 'forum',    icon: '💬', label: '各國論壇／遊記',   css: 'fp-platform-forum' },
    bluesky:  { id: 'bluesky',  icon: '🦋', label: 'Bluesky',         css: 'fp-platform-bluesky' },
    mastodon: { id: 'mastodon', icon: '🐘', label: 'Mastodon',        css: 'fp-platform-mastodon' },
    flickr:   { id: 'flickr',   icon: '📷', label: 'Flickr 實拍',      css: 'fp-platform-flickr' },
    youtube:  { id: 'youtube',  icon: '🎬', label: 'YouTube 旅台實拍', css: 'fp-platform-youtube' },
    google:   { id: 'google',   icon: '⭐', label: 'Google 地圖評論',  css: 'fp-platform-google' },
    reddit:   { id: 'reddit',   icon: '🟠', label: 'Reddit 討論',      css: 'fp-platform-reddit' },
    news:     { id: 'news',     icon: '📰', label: '國際旅遊媒體',     css: 'fp-platform-news' }
  };

  const FALLBACK_REGIONAL_FORUMS = [
    {
      countryCode: 'TW_EXPAT', countryName: '在台外僑社群', flag: '🇹🇼', lang: 'en',
      liveFeeds: ['Forumosa 在台外僑論壇 (旅遊/美食/活動)', 'TaiwanScene 深度誌'],
      explorerLinks: [
        { label: 'Forumosa 台灣旅遊', url: 'https://tw.forumosa.com/c/travel/travel-in-taiwan/107', live: true },
        { label: 'Forumosa 台北美食', url: 'https://tw.forumosa.com/c/food/taipei-xinbei-restaurants-bars-and-clubs/110', live: true },
        { label: 'TaiwanScene', url: 'https://taiwan-scene.com/', live: true }
      ]
    },
    {
      countryCode: 'JP', countryName: '日本', flag: '🇯🇵', lang: 'ja',
      liveFeeds: ['note.com 台灣旅行／台北／九份', 'はてなブックマーク'],
      explorerLinks: [
        { label: 'note.com 台湾旅行', url: 'https://note.com/hashtag/%E5%8F%B0%E6%B9%BE%E6%97%85%E8%A1%8C', live: true },
        { label: '4travel 台灣口碑', url: 'https://4travel.jp/overseas/area/asia/taiwan/tips/', live: false },
        { label: '食べログ 台北', url: 'https://tabelog.com/taiwan/', live: false }
      ]
    },
    {
      countryCode: 'HK', countryName: '香港／澳門', flag: '🇭🇰', lang: 'zh',
      liveFeeds: ['FlyAgain 港客攻略', '港客自由行討論'],
      explorerLinks: [
        { label: 'FlyAgain 台灣', url: 'https://flyagain.la/tag/%E5%8F%B0%E7%81%A3/', live: true },
        { label: 'LIHKG 旅遊台', url: 'https://lihkg.com/category/17', live: false },
        { label: 'U Travel 台灣', url: 'https://travel.ulifestyle.com.hk/tag/%E5%8F%B0%E7%81%A3', live: false }
      ]
    },
    {
      countryCode: 'KR', countryName: '韓國', flag: '🇰🇷', lang: 'ko',
      liveFeeds: ['韓網旅台美食住宿口碑'],
      explorerLinks: [
        { label: 'DCInside 대만갤', url: 'https://gall.dcinside.com/mgallery/board/lists?id=taiwan', live: false },
        { label: 'Naver 台灣遊記', url: 'https://search.naver.com/search.naver?query=%EB%8C%80%EB%A7%8C+%EC%97%AC%ED%96%89+%ED%9B%84%EA%B8%B0', live: false },
        { label: 'Theqoo 대만', url: 'https://theqoo.net/index.php?mid=travel&search_keyword=%EB%8C%80%EB%A7%8C&search_target=title_content', live: false }
      ]
    },
    {
      countryCode: 'TH', countryName: '泰國', flag: '🇹🇭', lang: 'th',
      liveFeeds: ['泰網旅台實評與美食討論'],
      explorerLinks: [
        { label: 'Pantip เที่ยวไต้หวัน', url: 'https://pantip.com/tag/%E0%B9%80%E0%B8%97%E0%B8%B5%E0%B9%88%E0%B8%A2%E0%B8%A7%E0%B9%84%E0%B8%95%E0%B9%89%E0%B8%AB%E0%B8%A7%E0%B8%B1%E0%B8%99', live: false },
        { label: 'Wongnai Taipei', url: 'https://www.wongnai.com/search?q=Taipei', live: false }
      ]
    },
    {
      countryCode: 'VN', countryName: '越南', flag: '🇻🇳', lang: 'vi',
      liveFeeds: ['VnExpress Du lịch', '越網旅台遊記'],
      explorerLinks: [
        { label: 'VnExpress Du lịch', url: 'https://vnexpress.net/du-lich', live: true },
        { label: 'Tinhte Đài Loan', url: 'https://tinhte.vn/search/?q=du+lich+dai+loan', live: false }
      ]
    },
    {
      countryCode: 'SGMY', countryName: '新加坡／馬來西亞', flag: '🇸🇬', lang: 'en',
      liveFeeds: ['SethLui 台灣美食', '新馬旅台攻略'],
      explorerLinks: [
        { label: 'SethLui Taiwan', url: 'https://sethlui.com/tag/taiwan/', live: true },
        { label: 'HardwareZone Taiwan', url: 'https://forums.hardwarezone.com.sg/search/1/?q=taipei+taiwan&o=date', live: false },
        { label: 'Lowyat Taiwan', url: 'https://forum.lowyat.net/index.php?act=Search&q=taiwan+travel', live: false }
      ]
    },
    {
      countryCode: 'IDPH', countryName: '印尼／菲律賓', flag: '🇮🇩', lang: 'id',
      liveFeeds: ['印尼・菲律賓旅台行程指南'],
      explorerLinks: [
        { label: 'Kaskus Traveller', url: 'https://www.kaskus.co.id/search?q=taiwan+travel', live: false },
        { label: 'r/phtravel Taiwan', url: 'https://www.reddit.com/r/phtravel/search/?q=taiwan&sort=new', live: false }
      ]
    },
    {
      countryCode: 'US', countryName: '歐美英語圈', flag: '🇺🇸', lang: 'en',
      liveFeeds: ['TaiwanObsessed', 'TaiwanEverything'],
      explorerLinks: [
        { label: 'TaiwanObsessed', url: 'https://www.taiwanobsessed.com/', live: true },
        { label: 'TaiwanEverything', url: 'https://taiwaneverything.cc/', live: true },
        { label: 'Reddit r/taiwantravel', url: 'https://www.reddit.com/r/taiwantravel/new/', live: false },
        { label: 'TripAdvisor Taiwan', url: 'https://www.tripadvisor.com/ShowForum-g293910-i9303-Taiwan.html', live: false }
      ]
    }
  ];

  const CATEGORY_META = {
    all:     { id: 'all',     icon: '✨', label: '全部主題', css: 'fp-cat-general' },
    scenic:  { id: 'scenic',  icon: '📍', label: '景點',     css: 'fp-cat-scenic' },
    food:    { id: 'food',    icon: '🍜', label: '在台飲食', css: 'fp-cat-food' },
    stay:    { id: 'stay',    icon: '🏨', label: '在台住宿', css: 'fp-cat-stay' },
    transit: { id: 'transit', icon: '🚇', label: '車站交通', css: 'fp-cat-transit' },
    general: { id: 'general', icon: '🌏', label: '綜合旅記', css: 'fp-cat-general' }
  };

  const SUBVIEW_DEFS = [
    { id: 'overview', icon: '📡', label: '即時總覽',     shortLabel: '即時總覽' },
    { id: 'north',    icon: '🚇', label: '北部全維度',   shortLabel: '北部專區' },
    { id: 'flights',  icon: '✈️', label: '航班與機場',   shortLabel: '航班車站' },
    { id: 'food',     icon: '☕', label: '美食與名店',   shortLabel: '咖啡名店' },
    { id: 'stay',     icon: '🏨', label: '在台住宿',     shortLabel: '在台住宿' },
    { id: 'demand',   icon: '🔮', label: '搜尋與預測',   shortLabel: '需求預測' },
    { id: 'deep',     icon: '🧭', label: '在台深度情報', shortLabel: '深度情報' }
  ];

  const NORTH_TIME_SLOTS = [
    { id: 'now',   label: '🔴 此刻即時',             short: '此刻即時', desc: '自動對應台灣現在時刻' },
    { id: '06-09', label: '🌅 06–09 早班與早餐',     short: '06–09',   desc: '早班紅眼進城、阜杭/傳統早餐與郊區出發' },
    { id: '09-12', label: '☀️ 09–12 觀光出發',       short: '09–12',   desc: '瑞芳九份/野柳出發、故宮與中正紀念堂尖峰' },
    { id: '12-15', label: '🍜 12–15 午間美食與Check-in', short: '12–15', desc: '永康街/西門午宴、機場班機首波入城辦理入住' },
    { id: '15-18', label: '🌇 15–18 夕照山城與進城', short: '15–18',   desc: '淡水/大稻埕夕陽、九份點燈與午班機潮湧入北車' },
    { id: '18-22', label: '🏮 18–22 夜市晚餐尖峰',   short: '18–22',   desc: '饒河/士林/寧夏/西門/101 夜景與晚餐人流最高峰' },
    { id: '22-02', label: '🌙 22–06 深夜與紅眼', short: '22–06',   desc: '深夜軌道收班休眠、24H 國光 1819 紅眼接駁與西門夜購' }
  ];

  const COUNTRY_FILTER_META = [
    { id: 'all',  flag: '🌐', label: '全部國家', langGroups: [] },
    { id: 'JP',   flag: '🇯🇵', label: '日本',     langGroups: ['ja'] },
    { id: 'KR',   flag: '🇰🇷', label: '韓國',     langGroups: ['ko'] },
    { id: 'HK',   flag: '🇭🇰', label: '港澳',     langGroups: ['zh'] },
    { id: 'US',   flag: '🇺🇸', label: '歐美',     langGroups: ['en', 'eu'] },
    { id: 'TH',   flag: '🇹🇭', label: '泰國',     langGroups: ['th'] },
    { id: 'VN',   flag: '🇻🇳', label: '越南',     langGroups: ['vi'] },
    { id: 'SGMY', flag: '🇸🇬🇲🇾', label: '新馬',   langGroups: ['en', 'zh'] }
  ];

  const FLIGHT_COUNTRY_FILTERS = [
    { id: 'all', flag: '🌐', label: '全部國家' },
    { id: 'JP',  flag: '🇯🇵', label: '日本' },
    { id: 'KR',  flag: '🇰🇷', label: '韓國' },
    { id: 'HK',  flag: '🇭🇰', label: '香港／澳門' },
    { id: 'US',  flag: '🇺🇸', label: '歐美長程' },
    { id: 'TH',  flag: '🇹🇭', label: '泰國' },
    { id: 'VN',  flag: '🇻🇳', label: '越南' },
    { id: 'SG',  flag: '🇸🇬', label: '新加坡' },
    { id: 'MY',  flag: '🇲🇾', label: '馬來西亞' },
    { id: 'PH',  flag: '🇵🇭', label: '菲律賓' }
  ];

  function getTaiwanCurrentHour() {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Taipei',
        hour: '2-digit',
        hour12: false
      }).formatToParts(new Date());
      const h = Number(parts.find((p) => p.type === 'hour')?.value);
      if (Number.isFinite(h)) return h % 24;
    } catch (_) {}
    return (new Date().getUTCHours() + 8) % 24;
  }

  function getTaiwanSlotIdForHour(h) {
    if (h >= 6 && h < 9) return '06-09';
    if (h >= 9 && h < 12) return '09-12';
    if (h >= 12 && h < 15) return '12-15';
    if (h >= 15 && h < 18) return '15-18';
    if (h >= 18 && h < 22) return '18-22';
    return '22-02';
  }

  function getCurrentTaiwanSlotId() {
    return getTaiwanSlotIdForHour(getTaiwanCurrentHour());
  }

  // 台灣主要軌道系統真實營運時段判斷（UTC+8，確保前端即時時鐘於深夜不誤報機捷／北捷／高鐵高峰）
  function getTaiwanTransitOps(ms = Date.now()) {
    const tw = new Date(ms + 8 * 3600 * 1000);
    const mins = tw.getUTCHours() * 60 + tw.getUTCMinutes();
    const airportMrtOpen = mins >= (5 * 60 + 55) && mins <= (23 * 60 + 35);
    const inTownCheckInOpen = mins >= (6 * 60) && mins <= (21 * 60 + 30);
    const taipeiMrtOpen = mins >= (6 * 60) || mins <= 35;
    const thsrOpen = mins >= (6 * 60 + 15) && mins <= (23 * 60 + 35);
    const khhMrtOpen = mins >= (5 * 60 + 55) || mins <= 15;
    const khhAirportCurfew = mins < (6 * 60 + 25);
    return { mins, airportMrtOpen, inTownCheckInOpen, taipeiMrtOpen, thsrOpen, khhMrtOpen, khhAirportCurfew };
  }

  function parseRelativeTimeToMs(relText) {
    const s = String(relText || '').toLowerCase();
    const now = Date.now();
    if (!s) return now - 3600 * 1000;
    const numMatch = s.match(/(\d+)/);
    const n = numMatch ? Math.max(1, Number(numMatch[1])) : 1;
    if (/剛剛|just now|second|秒/.test(s)) return now - 60 * 1000;
    if (/min|分鐘|分前/.test(s)) return now - n * 60 * 1000;
    if (/hour|小時|時間前/.test(s)) return now - n * 3600 * 1000;
    if (/day|天前|日前|일 전/.test(s)) return now - n * 86400 * 1000;
    if (/week|週前|週間前|주 전/.test(s)) return now - n * 7 * 86400 * 1000;
    if (/month|個月前|か月前|개월 전/.test(s)) return now - n * 30 * 86400 * 1000;
    if (/year|年前|년 전/.test(s)) return now - n * 365 * 86400 * 1000;
    return now - 2 * 86400 * 1000;
  }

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
    [/支持(中|英|日|韓|繁|簡|退稅|刷卡|行動支付|線上|離線|多語|系統|功能|裝置|格式|語音|翻譯|信用卡|Apple|Google|LINE)/gi, '支援$1'],
    [/联系/g, '聯絡'], [/聯繫/g, '聯絡'],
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
    [/(?:優惠|折扣|促銷|推薦)代碼/g, '優惠碼'], [/使用代碼/g, '使用優惠碼'], [/使用程式碼(?=\s*[:：A-Za-z0-9“"「『']|即可|享|折|省|獲得|兌換|領取|$)/g, '使用優惠碼'], [/(程式|原始|源|開發|編寫)代碼/g, '$1程式碼'], [/代码/g, '程式碼'],
    [/数据/g, '資料'], [/數據/g, '資料'],
    [/台灣觀光局|臺灣觀光局|台觀光局|台灣旅遊局|臺灣旅遊局|旅遊局/g, '台灣觀光署'],
    [/中央氣象局/g, '中央氣象署'],
    [/薄皮寮|薄皮老撾/g, '剝皮寮'], [/三營線/g, '三鶯線'], [/世界豆線大王/g, '世界豆漿大王'], [/安縵毒肉|阿萬阿柔/g, '阿萬鵝肉'],
    [/西西り咖啡|西施裡咖啡館?/g, '西西里咖啡'], [/阿關紅薯/g, '阿柑姨芋圓'], [/老江茶牛基/g, '老江紅茶牛奶'], [/蔣介石紀念館|蔣介石紀念堂/g, '中正紀念堂'],
    [/青天崗/g, '擎天崗'], [/板橋展雅夜市|展雅夜市/g, '板橋湳雅夜市'],
    [/爆生小籠包/g, '爆漿小籠包'], [/台北大步道/g, '台北大縱走'],
    [/白沙家/g, '白沙岬'], [/魚翁島/g, '漁翁島'],
    [/米克夏|米爾克夏/g, '迷客夏'], [/鳳梨蛋糕/g, '鳳梨酥'],
    [/千與千尋/g, '神隱少女'], [/羊角麵包/g, '可頌'],
    [/誠品光譜/g, '誠品生活'], [/立交橋/g, '陸橋'],
    [/原始文件/g, '原始檔案'], [/發帖/g, '發文'], [/點評/g, '評價'],
    [/意大利/g, '義大利'], [/攝氏度/g, '°C'], [/紅燒肉蓋飯/g, '滷肉飯'],
    [/富航豆沙|阜杭豆沙|富航黃豆醬|阜杭黃豆醬/g, '阜杭豆漿'],
    [/豆沙愛好者|黃豆醬愛好者/g, '豆漿愛好者'],
    [/台北的豆沙店|豆沙店/g, '豆漿店'],
    [/溫熱的豆沙|溫熱豆沙|熱豆沙|溫豆沙|溫熱的黃豆醬|溫黃豆醬|熱黃豆醬|熱豆湯|溫豆湯/g, '溫熱豆漿'],
    [/我的台灣早餐幾乎都是豆沙|用黃豆醬做的/g, (m) => m.replace(/豆沙|黃豆醬/g, '豆漿')],
    [/喝豆沙|吃豆沙|鹹豆沙|甜豆沙|冰豆沙|喝熱豆湯/g, (m) => m.replace(/豆沙|豆湯/g, '豆漿')],
    [/台灣旅遊課程/g, '台灣旅遊行程路線'],
    [/台北旅遊課程/g, '台北旅遊行程路線'],
    [/台北飯店諺語/g, '台北賦樂旅居 (Hotel Proverbs)'],
    [/铁轨/g, '鐵軌'], [/手里/g, '手裡'], [/拿着/g, '拿著'],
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
    if (/[\u3041-\u3096\u30a1-\u30fa]/.test(s)) return 'ja';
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

  let _persistTranslateTimer = null;
  function persistTranslateCache() {
    if (_persistTranslateTimer) clearTimeout(_persistTranslateTimer);
    _persistTranslateTimer = setTimeout(() => {
      _persistTranslateTimer = null;
      try {
        while (translateCacheMap.size > MAX_TRANSLATE_CACHE) {
          const oldest = translateCacheMap.keys().next().value;
          if (oldest === undefined) break;
          translateCacheMap.delete(oldest);
        }
        localStorage.setItem(STORAGE_KEYS.translateCache, JSON.stringify(Array.from(translateCacheMap.entries())));
      } catch (_) {}
    }, 600);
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
   * 八、多源貼文正規化、零政治雜訊防漏濾網、主題分類與前端直連採集器
   * -------------------------------------------------------------------------- */
  const SPAM_NOISE_RE = /(crypto\s*airdrop|buy\s+followers|onlyfans\.com|casino\s+bonus|forex\s+signal|t\.me\/.*invest|whatsapp\s*\+\d{8,}|porn|nsfw|xxx|escort)/i;
  const POLITICS_NOISE_RE = /(pla\s*navy|warship|missile|invasion|airspace\s*incursion|adiz|pentagon|senate|congress|white\s*house|state\s*department|diplomatic|geopolitic|sanction|tariff|election|referendum|parliament|impeach|recall\s*vote|tsmc\s*stock|semiconductor\s*war|cross-strait\s*tension|reunification|military\s*drill|weapon\s*sale|arms\s*sale|軍演|飛彈|共機|擾台|國防部|立法院|罷免|大選|民調|制裁|關稅|統獨|外交部長|中共|解放軍|軍事演習|選挙|外交問題|대만\s*침공|중국\s*군사|총통\s*선거)/i;
  const HEAVY_POLITICS_HARD_BLOCK_RE = /(pla\s*navy|warship|missile|invasion|airspace\s*incursion|military\s*drill|arms\s*sale|weapon\s*sale|cross-strait\s*tension|reunification|recall\s*vote|軍演|飛彈|共機|擾台|立法院衝突|罷免投票|解放軍|軍事演習|대만\s*침공)/i;
  const STRONG_TRAVEL_CONTEXT_RE = /(travel|trip|visit|tour|tourist|sightseeing|night\s*market|street\s*food|boba|bubble\s*tea|beef\s*noodle|xiaolongbao|dumpling|mango\s*ice|breakfast|cafe|hotel|hostel|airbnb|mrt|hsr|train|airport|flight|jiufen|shifen|ximen|ximending|taipei\s*101|yehliu|tamsui|beitou|alishan|sun\s*moon\s*lake|taroko|tainan|kaohsiung|kenting|yongkang|raohe|shilin|ningxia|旅行|観光|夜市|グルメ|美食|小籠包|牛肉麵|芒果冰|珍珠奶茶|飯店|民宿|捷運|高鐵|機場|景點|여행|맛집|야시장|호텔|지우펀|스펀|시먼딩|เที่ยว|ตลาดกลางคืน|du\s*lịch|wisata)/i;

  const FOOD_CAT_RE = /(night\s*market|street\s*food|foodie|delicious|yummy|restaurant|dinner|lunch|breakfast|brunch|boba|bubble\s*tea|milk\s*tea|xiaolongbao|din\s*tai\s*fung|dumpling|beef\s*noodle|braised\s*pork|lu\s*rou\s*fan|stinky\s*tofu|oyster\s*omelet|pepper\s*bun|mango\s*ice|shaved\s*ice|pineapple\s*cake|soy\s*milk|teahouse|tea\s*house|cafe|coffee|ramen|noodle|snack|eat|eating|ate|美食|夜市|小吃|小籠包|鼎泰豐|牛肉麵|滷肉飯|臭豆腐|胡椒餅|芒果冰|珍珠奶茶|珍奶|豆漿|麵線|茶樓|餐廳|早餐|宵夜|グルメ|美味しい|食べ歩き|小籠包|タピオカ|朝ごはん|맛집|야시장|먹방|우육면|샤오롱바오|버블티|망고빙수|อาหาร|ชานมไข่มุก|อร่อย|ẩm\s*thực|trà\s*sữa|mì\s*bò)/i;
  const STAY_CAT_RE = /(hotel|hostel|airbnb|stay|staying|stayed|check[\s-]?in|check[\s-]?out|room|suite|resort|minsu|guesthouse|inn|boutique\s*hotel|hot\s*spring\s*hotel|accommodation|lodging|booking\.com|agoda|lobby|飯店|旅館|民宿|住宿|入住|退房|訂房|青旅|溫泉飯店|旅宿|商旅|ホテル|宿泊|チェックイン|宿|호텔|숙소|숙박|체크인|게스트하우스|โรงแรม|ที่พัก|khách\s*sạn|lưu\s*trú)/i;
  const TRANSIT_CAT_RE = /(mrt|metro|subway|hsr|thsr|high\s*speed\s*rail|airport\s*express|airport\s*mrt|taoyuan\s*airport|songshan\s*airport|taipei\s*main\s*station|\btpe\b|\btsa\b|\btra\b|train|station|railway|bus|shuttle|easycard|youbike|gondola|ferry|transit|flight|boarding|landed|landing|arrival|departure|layover|terminal|捷運|機捷|機場捷運|高鐵|台鐵|車站|台北車站|桃園機場|松山機場|瑞芳站|悠遊卡|公車|客運|班機|航班|電車|駅|空港|新幹線|MRT|지하철|공항철도|기차|공항|타오위안|역|รถไฟฟ้า|สนามบิน|tàu\s*điện|sân\s*bay)/i;
  const SCENIC_CAT_RE = /(view|sunset|sunrise|mountain|trail|hike|hiking|temple|shrine|museum|old\s*street|lantern|beach|geopark|waterfall|hot\s*spring|park|wharf|tower|observatory|landmark|monument|scenery|photo|photography|景點|老街|步道|夕陽|夜景|古蹟|寺廟|博物館|國家公園|溫泉|瀑布|天燈|山城|碼頭|観光|景色|絶景|夜景|풍경|관광|야경|전망대|ที่เที่ยว|điểm\s*đến)/i;

  function normalizePlatform(raw) {
    const p = String(raw || '').toLowerCase();
    if (p === 'forum' || p.includes('note.com') || p.includes('hatena') || p.includes('flyagain') || p.includes('vnexpress') || p.includes('taiwanobsessed')) return 'forum';
    if (p.includes('bsky') || p.includes('bluesky')) return 'bluesky';
    if (p.includes('mastodon') || p.includes('fedibird') || p.includes('mstdn') || p.includes('fediverse')) return 'mastodon';
    if (p.includes('flickr')) return 'flickr';
    if (p.includes('youtube') || p === 'yt' || p.includes('youtu.be')) return 'youtube';
    if (p.includes('google') || p.includes('places')) return 'google';
    if (p.includes('reddit')) return 'reddit';
    return 'news';
  }

  function normalizeCategoryCode(raw) {
    const c = String(raw || '').trim().toLowerCase();
    if (!c) return '';
    if (c === 'scenic' || c === 'attraction' || c === 'spot' || c === 'landmark' || c === 'sightseeing') return 'scenic';
    if (c === 'food' || c === 'dining' || c === 'eat' || c === 'nightmarket' || c === 'restaurant') return 'food';
    if (c === 'stay' || c === 'hotel' || c === 'accommodation' || c === 'lodging') return 'stay';
    if (c === 'transit' || c === 'transport' || c === 'station' || c === 'flight' || c === 'traffic') return 'transit';
    if (c === 'general' || c === 'travel' || c === 'other') return 'general';
    return '';
  }

  function classifyPostCategories(text, textZh, spots, tags, backendCategory) {
    const hay = `${text || ''} ${textZh || ''} ${(Array.isArray(tags) ? tags.join(' ') : '')} ${(spots || []).map((s) => `${s.name} ${s.en} ${s.category || ''}`).join(' ')}`;
    const matched = [];
    const isFood = FOOD_CAT_RE.test(hay);
    const isStay = STAY_CAT_RE.test(hay);
    const isTransit = TRANSIT_CAT_RE.test(hay);
    const isScenic = SCENIC_CAT_RE.test(hay) || (Array.isArray(spots) && spots.length > 0);

    if (isFood) matched.push('food');
    if (isStay) matched.push('stay');
    if (isTransit) matched.push('transit');
    if (isScenic) matched.push('scenic');

    const backendNorm = normalizeCategoryCode(backendCategory);
    if (backendNorm && backendNorm !== 'general' && !matched.includes(backendNorm)) {
      matched.unshift(backendNorm);
    }

    let primary = backendNorm || '';
    if (!primary || primary === 'general') {
      if (isStay && !isFood) primary = 'stay';
      else if (isFood) primary = 'food';
      else if (isStay) primary = 'stay';
      else if (isTransit && (!spots || spots.length === 0 || spots.some((s) => s.id === 'taoyuan-airport'))) primary = 'transit';
      else if (isScenic) primary = 'scenic';
      else if (isTransit) primary = 'transit';
      else primary = 'general';
    }
    if (!matched.includes(primary)) matched.unshift(primary);
    return { primary, list: matched };
  }

  function normalizePost(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const platform = normalizePlatform(raw.platform || raw.source || raw.provider);
    const pMeta = PLATFORM_META[platform] || PLATFORM_META.news;
    const text = stripHtmlToText(raw.text || raw.content || raw.title || raw.body || '');
    if (!text) return null;

    // 零政治雜訊前端防漏安全濾網
    const rawTagsStr = Array.isArray(raw.tags) ? raw.tags.join(' ') : '';
    const checkCombined = `${text} ${raw.textZh || raw.translatedText || ''} ${rawTagsStr}`;
    if (SPAM_NOISE_RE.test(checkCombined)) return null;
    const hasStrongTravel = STRONG_TRAVEL_CONTEXT_RE.test(checkCombined);
    if (POLITICS_NOISE_RE.test(checkCombined) && !hasStrongTravel) return null;
    if (HEAVY_POLITICS_HARD_BLOCK_RE.test(checkCombined) && !FOOD_CAT_RE.test(checkCombined) && !STAY_CAT_RE.test(checkCombined) && !SCENIC_CAT_RE.test(checkCombined)) {
      return null;
    }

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
    const detected = detectSpotsInText(`${text} ${textZh} ${rawTagsStr}`);
    for (let i = 0; i < detected.length; i++) {
      spotMap.set(detected[i].id, detected[i]);
    }
    const spots = Array.from(spotMap.values());

    // 主題分類識別 (scenic / food / stay / transit / general)
    const cleanTags = Array.isArray(raw.tags) ? raw.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 6) : [];
    const catInfo = classifyPostCategories(text, textZh, spots, cleanTags, raw.category || raw.topic);
    const catMeta = CATEGORY_META[catInfo.primary] || CATEGORY_META.general;

    const createdAt = raw.createdAt || raw.publishedAt || raw.publishTime || raw.date || raw.timestamp || '';
    const tsMs = createdAt ? Date.parse(createdAt) : (Number.isFinite(Number(raw.timestampMs)) ? Number(raw.timestampMs) : Date.now());
    const safeTs = Number.isFinite(tsMs) ? tsMs : Date.now();
    const url = sanitizeHttpUrl(raw.url || raw.permalink || raw.link || '');

    const metricsObj = raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : {};
    const likes = Number(metricsObj.likes ?? raw.likeCount ?? raw.likes ?? raw.score ?? 0) || 0;
    const reposts = Number(metricsObj.reposts ?? raw.repostCount ?? raw.reposts ?? raw.reblogs ?? 0) || 0;
    const replies = Number(metricsObj.replies ?? raw.replyCount ?? raw.replies ?? raw.comments ?? 0) || 0;
    const rating = Number(raw.rating || 0) || 0;

    const trackPlatform = String(
      rawAuthor.trackPlatform ||
      (platform === 'bluesky' || platform === 'mastodon' || platform === 'flickr' ? platform : '')
    ).trim().toLowerCase();

    const trackable = Boolean(
      rawAuthor.trackable !== undefined ? rawAuthor.trackable :
      ((platform === 'bluesky' && (authorId || authorHandle)) ||
       (platform === 'mastodon' && (authorId || authorHandle) && instance) ||
       (platform === 'flickr' && authorId) ||
       (trackPlatform === 'note' && authorId))
    );

    const ageHours = Math.max(0.5, (Date.now() - safeTs) / 3600000);
    const recencyBoost = Math.max(0, 32 - Math.min(32, ageHours * 0.6));
    const heatScore = Math.round(
      (Number(raw.heatScore) || 0) ||
      (recencyBoost + Math.min(45, likes * 0.9 + reposts * 1.6 + replies * 1.2) + (images.length > 0 ? 12 : 0) + spots.length * 6)
    );

    const forumCountry = String(raw.forumCountry || '').trim().toUpperCase();
    const forumSite = String(raw.forumSite || '').trim();
    const otaPlatform = String(raw.otaPlatform || '').trim();
    const customPlatformLabel = platform === 'forum' && raw.sourceLabel
      ? String(raw.sourceLabel).trim()
      : pMeta.label;
    const displayFlag = String(raw.langFlag || '').trim() || langMeta.flag;
    const displayLangLabel = String(raw.langLabel || '').trim() || langMeta.label;
    const rawTitle = stripHtmlToText(raw.title || '').trim();
    const cleanTitle = (rawTitle && rawTitle.length >= 4 && rawTitle.length <= 160 && rawTitle !== text) ? rawTitle : '';

    return {
      id: String(raw.id || raw.uri || url || `${platform}_${authorHandle}_${safeTs}_${text.slice(0, 16)}`),
      platform,
      platformLabel: customPlatformLabel,
      platformIcon: platform === 'forum' && raw.sourceLabel ? '' : pMeta.icon,
      platformCss: pMeta.css,
      forumCountry,
      forumSite,
      otaPlatform,
      title: cleanTitle,
      category: catInfo.primary,
      categories: catInfo.list,
      categoryLabel: catMeta.label,
      categoryIcon: catMeta.icon,
      categoryCss: catMeta.css,
      rating,
      instance,
      author: {
        id: authorId,
        did: String(rawAuthor.did || (platform === 'bluesky' && authorId.startsWith('did:') ? authorId : '')),
        handle: authorHandle,
        name: authorName,
        avatar,
        profileUrl: profileUrl || (platform === 'bluesky' && authorHandle ? `https://bsky.app/profile/${encodeURIComponent(authorHandle)}` : ''),
        instance,
        trackable,
        trackPlatform: trackPlatform || (trackable ? platform : '')
      },
      text,
      textZh,
      lang,
      langGroup: langMeta.group,
      flag: displayFlag,
      langLabel: displayLangLabel,
      createdAt: new Date(safeTs).toISOString(),
      timestampMs: safeTs,
      url,
      images: images.slice(0, 4),
      spots,
      metrics: { likes, reposts, replies },
      tags: cleanTags,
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

  // 原生支援 CORS 的 Bluesky 即時台灣旅遊貼文補充器（使用公開免驗證 getFeed 端點，三端皆可用！）
  async function fetchBlueskyLivePosts() {
    const feeds = [
      'at://did:plc:sqwcde6wxdzcdzubslnuutx4/app.bsky.feed.generator/aaaianngf6nlm',
      'at://did:plc:jgysjlql3r6m27bhjlmmfqlv/app.bsky.feed.generator/aaaabumghtr44',
      'at://did:plc:t33iiwyhkzwepm3y6h2shwlk/app.bsky.feed.generator/tag-taiwan'
    ];
    const posts = [];
    const results = await Promise.allSettled(
      feeds.map(async (feedUri) => {
        const url = `https://public.api.bsky.app/xrpc/app.bsky.feed.getFeed?feed=${encodeURIComponent(feedUri)}&limit=20`;
        const resp = await fetchWithTimeout(url, { method: 'GET' }, 9000);
        if (!resp.ok) return [];
        const data = await resp.json();
        return Array.isArray(data.feed) ? data.feed.map((f) => f && f.post).filter(Boolean) : [];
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
            profileUrl: sanitizeHttpUrl(acc.url || ''),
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
    const platform = author.trackPlatform || (seedPost && seedPost.author && seedPost.author.trackPlatform) || (seedPost && seedPost.platform) || author.platform || 'bluesky';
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
                authorPhoto: sanitizeHttpUrl(r.authorPhoto || ''),
                rating: Number(r.rating) || 0,
                relativeTime: r.relativeTime || '',
                publishTime: r.publishTime || '',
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
        authorPhoto: sanitizeHttpUrl(r.authorAttribution && r.authorAttribution.photoUri),
        rating: Number(r.rating) || 0,
        relativeTime: r.relativePublishTimeDescription || '',
        publishTime: r.publishTime || '',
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
   * 十一B、全維度情報資料集與相容適配層 (北部16大車站/10路線/食宿12熱區/航班/搜尋需求)
   * -------------------------------------------------------------------------- */
  const NORTH_STATIONS_CATALOG = [
    {
      id: 'taipei-main', name: '台北車站（機捷A1／北捷／台鐵／高鐵）', shortName: '台北車站',
      lat: 25.0478, lon: 121.5170, systems: ['機捷', '北捷', '台鐵', '高鐵'],
      spotIds: ['ximending', 'cks-memorial', 'dadaocheng', 'huashan-1914'],
      keywords: ['taipei main', '台北車站', '北車', 'airport mrt', '機捷', 'a1'],
      camKeywords: ['台北車站', '忠孝西', '北門', '台北'],
      googleQuery: 'Taipei Main Station Taiwan', igTag: '台北車站',
      transfers: ['機捷直達桃園機場 35 分', '高鐵南下台中 48 分／左營 96 分', '台鐵區間車往瑞芳 45 分'],
      bySlot: { '06-09': 82, '09-12': 90, '12-15': 94, '15-18': 96, '18-22': 89, '22-02': 74 },
      byCountry: { JP: 92, KR: 90, HK: 94, US: 88, TH: 86, VN: 82, SGMY: 90 }
    },
    {
      id: 'ximen', name: '捷運西門站（西門町核心）', shortName: '西門站',
      lat: 25.0421, lon: 121.5082, systems: ['北捷'],
      spotIds: ['ximending', 'longshan-temple'],
      keywords: ['ximen', 'ximending', '西門', '시먼딩', 'シーメン'],
      camKeywords: ['西門', '萬華', '中華路', '北門'],
      googleQuery: 'Ximen MRT Station Ximending Taipei', igTag: '西門町',
      transfers: ['北捷板南線 1 站即達台北車站 (3 分)', '公車 965 直達九份 (65 分)', '步行至西門紅樓 2 分'],
      bySlot: { '06-09': 46, '09-12': 68, '12-15': 88, '15-18': 94, '18-22': 99, '22-02': 84 },
      byCountry: { JP: 84, KR: 97, HK: 98, US: 82, TH: 95, VN: 88, SGMY: 96 }
    },
    {
      id: 'airport-t1t2', name: '桃園機場站（機捷 A12／A13）', shortName: '桃園機場 A12/A13',
      lat: 25.0797, lon: 121.2342, systems: ['機捷', '客運'],
      spotIds: ['taoyuan-airport'],
      keywords: ['taoyuan airport', 'tpe', '桃園機場', '타오위안 공항', '桃園空港'],
      camKeywords: ['桃園國際機場', '桃園機場', '青埔'],
      googleQuery: 'Taiwan Taoyuan International Airport Terminal 1 2', igTag: '桃園機場',
      transfers: ['機捷直達車至台北車站 A1 (35 分)', '機捷普通車至高鐵桃園站 A18 (18 分)', '國光客運 1819 24H 往返北車 (55 分)'],
      bySlot: { '06-09': 86, '09-12': 82, '12-15': 95, '15-18': 92, '18-22': 88, '22-02': 91 },
      byCountry: { JP: 94, KR: 93, HK: 92, US: 90, TH: 88, VN: 86, SGMY: 91 }
    },
    {
      id: 'taipei-101-mrt', name: '捷運台北101／世貿站（信義商圈）', shortName: '台北101/世貿',
      lat: 25.0330, lon: 121.5637, systems: ['北捷'],
      spotIds: ['taipei-101', 'xiangshan'],
      keywords: ['taipei 101', '台北101', '信義', 'xinyi', '象山', '타이베이101'],
      camKeywords: ['101', '象山', '信義', '市府'],
      googleQuery: 'Taipei 101 World Trade Center MRT Station', igTag: '台北101',
      transfers: ['紅線直達東門永康街 (7 分) 與北車 (14 分)', '往南 1 站即達象山步道 (3 分)', '步行連通鼎泰豐與觀景台'],
      bySlot: { '06-09': 38, '09-12': 74, '12-15': 89, '15-18': 92, '18-22': 96, '22-02': 62 },
      byCountry: { JP: 90, KR: 88, HK: 84, US: 96, TH: 89, VN: 92, SGMY: 86 }
    },
    {
      id: 'zhongshan', name: '捷運中山站（南西文青與日客飯店圈）', shortName: '中山站',
      lat: 25.0527, lon: 121.5204, systems: ['北捷'],
      spotIds: ['ningxia-night-market', 'dadaocheng'],
      keywords: ['zhongshan', '中山', '南西', '寧夏', '中山駅'],
      camKeywords: ['中山', '寧夏', '大同', '台北'],
      googleQuery: 'Zhongshan MRT Station Taipei', igTag: '中山站',
      transfers: ['紅線／綠線雙線交會，1 站達北車 (2 分)', '步行至寧夏夜市 7 分', '周邊林森北／南京西日系商旅密集'],
      bySlot: { '06-09': 44, '09-12': 66, '12-15': 84, '15-18': 90, '18-22': 92, '22-02': 58 },
      byCountry: { JP: 96, KR: 86, HK: 88, US: 76, TH: 78, VN: 72, SGMY: 82 }
    },
    {
      id: 'dongmen', name: '捷運東門站（永康街小籠包／芒果冰）', shortName: '東門站',
      lat: 25.0338, lon: 121.5287, systems: ['北捷'],
      spotIds: ['yongkang-street', 'cks-memorial'],
      keywords: ['dongmen', 'yongkang', '東門', '永康街', '鼎泰豐', '융캉제'],
      camKeywords: ['永康', '東門', '大安'],
      googleQuery: 'Dongmen MRT Station Yongkang Street Taipei', igTag: '永康街',
      transfers: ['5 號出口步行 2 分即達永康街美食圈', '紅線往北 1 站達中正紀念堂 (2 分)', '紅線往東 3 站達台北 101 (7 分)'],
      bySlot: { '06-09': 42, '09-12': 72, '12-15': 95, '15-18': 86, '18-22': 88, '22-02': 32 },
      byCountry: { JP: 96, KR: 92, HK: 88, US: 86, TH: 82, VN: 74, SGMY: 84 }
    },
    {
      id: 'songshan', name: '松山車站（台鐵／北捷綠線‧饒河夜市）', shortName: '松山車站',
      lat: 25.0501, lon: 121.5782, systems: ['台鐵', '北捷'],
      spotIds: ['raohe-night-market'],
      keywords: ['songshan', 'raohe', '饒河', '松山', '라오허제'],
      camKeywords: ['饒河', '松山', '彩虹橋'],
      googleQuery: 'Songshan Station Raohe Street Night Market Taipei', igTag: '饒河夜市',
      transfers: ['北捷 5 號出口步行 2 分即達饒河街夜市牌樓', '台鐵直達瑞芳 (38 分) 與基隆 (36 分)', '鄰近五分埔與彩虹橋河濱'],
      bySlot: { '06-09': 34, '09-12': 48, '12-15': 56, '15-18': 76, '18-22': 97, '22-02': 68 },
      byCountry: { JP: 88, KR: 90, HK: 86, US: 92, TH: 84, VN: 78, SGMY: 86 }
    },
    {
      id: 'ruifang', name: '台鐵瑞芳站（九份／十分／平溪轉乘樞紐）', shortName: '瑞芳車站',
      lat: 25.1089, lon: 121.8062, systems: ['台鐵', '客運'],
      spotIds: ['jiufen', 'shifen', 'pingxi'],
      keywords: ['ruifang', 'jiufen', 'shifen', '瑞芳', '九份', '十分', '지우펀', '스펀'],
      camKeywords: ['九份', '瑞芳', '十分', '平溪'],
      googleQuery: 'Ruifang Railway Station New Taipei Taiwan', igTag: '九份',
      transfers: ['站前轉乘 788／827／1062 公車 15 分抵九份', '站內轉乘台鐵平溪支線 28 分抵十分老街', '台鐵自強／區間快往台北 40–50 分'],
      bySlot: { '06-09': 48, '09-12': 89, '12-15': 92, '15-18': 96, '18-22': 82, '22-02': 18 },
      byCountry: { JP: 96, KR: 95, HK: 86, US: 88, TH: 92, VN: 84, SGMY: 88 }
    },
    {
      id: 'jiantan', name: '捷運劍潭站（士林夜市門戶）', shortName: '劍潭站',
      lat: 25.0849, lon: 121.5251, systems: ['北捷'],
      spotIds: ['shilin-night-market', 'npm', 'yangmingshan'],
      keywords: ['jiantan', 'shilin', '劍潭', '士林夜市', '스린야시장', '陽明山'],
      camKeywords: ['士林', '劍潭', '圓山', '故宮'],
      googleQuery: 'Jiantan MRT Station Shilin Night Market Taipei', igTag: '士林夜市',
      transfers: ['1 號出口步行 4 分即達士林夜市', '站外轉乘紅 5／260 公車往陽明山 (35 分)', '往北 1 站士林轉紅 30 往故宮 (15 分)'],
      bySlot: { '06-09': 36, '09-12': 58, '12-15': 62, '15-18': 78, '18-22': 95, '22-02': 60 },
      byCountry: { JP: 86, KR: 88, HK: 86, US: 84, TH: 90, VN: 88, SGMY: 90 }
    },
    {
      id: 'longshan-mrt', name: '捷運龍山寺站（艋舺古蹟與萬華小吃）', shortName: '龍山寺站',
      lat: 25.0352, lon: 121.4998, systems: ['北捷'],
      spotIds: ['longshan-temple'],
      keywords: ['longshan', 'lungshan', '龍山寺', '萬華', '용산사', 'りゅうざんじ'],
      camKeywords: ['龍山寺', '萬華', '艋舺'],
      googleQuery: 'Longshan Temple MRT Station Taipei', igTag: '龍山寺',
      transfers: ['1 號出口步行 2 分即達艋舺龍山寺', '板南線 1 站即達西門町 (2 分)', '鄰近剝皮寮歷史街區與華西街夜市'],
      bySlot: { '06-09': 54, '09-12': 82, '12-15': 78, '15-18': 80, '18-22': 76, '22-02': 30 },
      byCountry: { JP: 90, KR: 84, HK: 78, US: 82, TH: 94, VN: 82, SGMY: 80 }
    },
    {
      id: 'cks-mrt', name: '捷運中正紀念堂站（自由廣場）', shortName: '中正紀念堂站',
      lat: 25.0327, lon: 121.5183, systems: ['北捷'],
      spotIds: ['cks-memorial'],
      keywords: ['chiang kai-shek', 'liberty square', '中正紀念堂', '自由廣場', '중정기념당'],
      camKeywords: ['中正紀念堂', '自由廣場', '小南門'],
      googleQuery: 'Chiang Kai-shek Memorial Hall MRT Station Taipei', igTag: '中正紀念堂',
      transfers: ['5 號出口直通兩廳院與自由廣場', '紅線往東 1 站達東門永康街 (2 分)', '綠線往北 2 站達西門站 (5 分)'],
      bySlot: { '06-09': 48, '09-12': 86, '12-15': 84, '15-18': 82, '18-22': 64, '22-02': 20 },
      byCountry: { JP: 82, KR: 88, HK: 76, US: 90, TH: 84, VN: 84, SGMY: 80 }
    },
    {
      id: 'beimen', name: '捷運北門站（連通機捷 A1‧大稻埕迪化街）', shortName: '北門站',
      lat: 25.0496, lon: 121.5102, systems: ['北捷', '機捷'],
      spotIds: ['dadaocheng', 'ximending'],
      keywords: ['beimen', 'dadaocheng', 'dihua', '北門', '大稻埕', '迪化街', '다다오청'],
      camKeywords: ['大稻埕', '迪化', '北門', '延平'],
      googleQuery: 'Beimen MRT Station Dadaocheng Taipei', igTag: '大稻埕',
      transfers: ['地下連通道步行 5 分直達機捷 A1 台北車站', '步行 8 分達迪化街與大稻埕碼頭貨櫃市集', '綠線 1 站即達西門 (2 分) 或中山 (2 分)'],
      bySlot: { '06-09': 46, '09-12': 68, '12-15': 78, '15-18': 91, '18-22': 82, '22-02': 38 },
      byCountry: { JP: 90, KR: 84, HK: 88, US: 80, TH: 76, VN: 70, SGMY: 82 }
    },
    {
      id: 'tamsui-mrt', name: '捷運淡水站（老街與漁人碼頭夕照）', shortName: '淡水站',
      lat: 25.1678, lon: 121.4456, systems: ['北捷'],
      spotIds: ['tamsui'],
      keywords: ['tamsui', 'danshui', '淡水', '漁人碼頭', '단수이', 'たんすい'],
      camKeywords: ['淡水', '漁人碼頭', '八里'],
      googleQuery: 'Tamsui MRT Station Old Street New Taipei', igTag: '淡水老街',
      transfers: ['北捷紅線直達台北車站 (38 分)', '轉搭紅 26 公車或渡輪前往漁人碼頭 (15 分)', '渡輪 8 分往返八里左岸'],
      bySlot: { '06-09': 24, '09-12': 58, '12-15': 76, '15-18': 94, '18-22': 78, '22-02': 16 },
      byCountry: { JP: 84, KR: 92, HK: 88, US: 78, TH: 80, VN: 76, SGMY: 84 }
    },
    {
      id: 'xinbeitou', name: '捷運新北投站（北投溫泉與地熱谷）', shortName: '新北投站',
      lat: 25.1370, lon: 121.5025, systems: ['北捷'],
      spotIds: ['beitou'],
      keywords: ['beitou', 'xinbeitou', '北投', '新北投', '溫泉', '地熱谷', '베이터우'],
      camKeywords: ['北投', '關渡', '陽明山'],
      googleQuery: 'Xinbeitou MRT Station Beitou Hot Springs Taipei', igTag: '北投溫泉',
      transfers: ['紅線至北投站轉支線 3 分抵新北投', '步行 6 分達北投圖書館與溫泉博物館', '往北 15 分接淡水老街順遊'],
      bySlot: { '06-09': 32, '09-12': 72, '12-15': 80, '15-18': 86, '18-22': 74, '22-02': 24 },
      byCountry: { JP: 86, KR: 90, HK: 88, US: 78, TH: 76, VN: 72, SGMY: 84 }
    },
    {
      id: 'keelung-tra', name: '台鐵基隆站（廟口夜市與國際郵輪港）', shortName: '基隆車站',
      lat: 25.1319, lon: 121.7389, systems: ['台鐵', '郵輪'],
      spotIds: ['keelung-miaokou', 'yehliu'],
      keywords: ['keelung', 'miaokou', '基隆', '廟口', '和平島', '正濱', '지룽'],
      camKeywords: ['基隆', '和平島', '正濱', '潮境'],
      googleQuery: 'Keelung Railway Station Miaokou Night Market Taiwan', igTag: '基隆廟口',
      transfers: ['步行 7 分抵基隆廟口夜市', '轉 101／T99 公車抵正濱漁港與和平島 (20 分)', '790／862 公車往野柳地質公園 (35 分)'],
      bySlot: { '06-09': 36, '09-12': 64, '12-15': 72, '15-18': 78, '18-22': 86, '22-02': 30 },
      byCountry: { JP: 82, KR: 78, HK: 80, US: 86, TH: 74, VN: 72, SGMY: 78 }
    },
    {
      id: 'taoyuan-hsr', name: '高鐵桃園站（機捷 A18‧青埔轉乘樞紐）', shortName: '高鐵桃園 A18',
      lat: 25.0133, lon: 121.2149, systems: ['高鐵', '機捷'],
      spotIds: ['taoyuan-airport', 'daxi-old-street'],
      keywords: ['taoyuan hsr', 'qingpu', 'xpark', '高鐵桃園', '青埔', '華泰名品城', 'a18'],
      camKeywords: ['青埔', '桃園高鐵', '桃園機場'],
      googleQuery: 'THSR Taoyuan Station Qingpu Taiwan', igTag: '華泰名品城',
      transfers: ['機捷往返桃園機場 A12/A13 僅 18 分', '高鐵直達台中 38 分／台南 86 分／高雄左營 100 分', '步行 3 分抵華泰名品城與 Xpark'],
      bySlot: { '06-09': 62, '09-12': 78, '12-15': 84, '15-18': 86, '18-22': 76, '22-02': 48 },
      byCountry: { JP: 82, KR: 80, HK: 88, US: 84, TH: 82, VN: 80, SGMY: 88 }
    }
  ];

  const NORTH_MOBILITY_ROUTES_FALLBACK = [
    { id: 'tpe-tms', title: '桃園機場 ⇄ 台北車站', modes: ['機捷直達車', '國光1819'], duration: '35–55 分', fare: 'NT$160 / $135', peakSlot: '12–18 & 22–02', countries: ['🇯🇵', '🇰🇷', '🇭🇰', '🇺🇸', '🇹🇭'], note: '國際旅客抵台首段最密集幹線，A1 支援預辦登機' },
    { id: 'tpe-jiufen', title: '台北／西門 ⇄ 九份老街', modes: ['965 快速公車', '1062 客運', '台鐵瑞芳轉公車'], duration: '60–75 分', fare: 'NT$90–105', peakSlot: '14–20 夕照點燈', countries: ['🇯🇵', '🇰🇷', '🇹🇭', '🇭🇰'], note: '西門與板橋可直上 965；週末建議避開 17:30 下山尖峰' },
    { id: 'tpe-shifen', title: '台北車站 ⇄ 十分／平溪天燈', modes: ['台鐵至瑞芳轉平溪線', '木柵 795 公車'], duration: '80–90 分', fare: 'NT$80–95', peakSlot: '09–15 放天燈', countries: ['🇰🇷', '🇯🇵', '🇹🇭', '🇸🇬'], note: '常與九份串聯為「野柳＋十分＋九份」北部一日遊' },
    { id: 'tpe-yehliu', title: '台北車站 ⇄ 野柳地質公園', modes: ['國光客運 1815', '台灣好行 716'], duration: '70–80 分', fare: 'NT$98', peakSlot: '09–13 上午團客', countries: ['🇰🇷', '🇯🇵', '🇻🇳', '🇺🇸'], note: '韓國與日本旅客打卡女王頭首選北海岸路線' },
    { id: 'ximen-101', title: '西門町 ⇄ 台北101／象山', modes: ['北捷板南線轉紅線', '信義幹線公車'], duration: '22–28 分', fare: 'NT$25', peakSlot: '16–22 夜景購物', countries: ['🇺🇸', '🇰🇷', '🇭🇰', '🇹🇭'], note: '台北最經典東西橫軸：傍晚登象山拍 101 日落夜景' },
    { id: 'dongmen-raohe', title: '永康街（東門）⇄ 饒河夜市（松山）', modes: ['北捷紅線轉綠線'], duration: '20–25 分', fare: 'NT$25', peakSlot: '17–21 晚餐夜市', countries: ['🇯🇵', '🇺🇸', '🇰🇷', '🇸🇬'], note: '午後永康街吃冰喝茶，傍晚直切松山站逛饒河吃胡椒餅' },
    { id: 'tpe-tamsui', title: '台北車站／西門 ⇄ 淡水老街／漁人碼頭', modes: ['北捷淡水信義線', '渡輪／紅26'], duration: '40–50 分', fare: 'NT$50', peakSlot: '15–19 河岸夕陽', countries: ['🇰🇷', '🇯🇵', '🇭🇰', '🇲🇾'], note: '免轉車一線直達，常與北投溫泉排成紅線一日遊' },
    { id: 'tpe-beitou', title: '台北車站 ⇄ 北投溫泉／地熱谷', modes: ['北捷紅線轉新北投支線'], duration: '30–35 分', fare: 'NT$35', peakSlot: '10–17 泡湯散步', countries: ['🇯🇵', '🇭🇰', '🇰🇷', '🇸🇬'], note: '秋冬與雨天高人氣備案，溫泉博物館與地熱谷免門票' },
    { id: 'tpe-keelung', title: '台北 ⇄ 基隆廟口／正濱漁港', modes: ['台鐵區間車', '國光 1813 客運'], duration: '45–55 分', fare: 'NT$41–60', peakSlot: '15–21 海港夜市', countries: ['🇺🇸', '🇯🇵', '🇭🇰'], note: '郵輪靠港日白晝外籍客大增，晚間集中廟口小吃' },
    { id: 'tpe-hsr-south', title: '桃園機場 ⇄ 高鐵桃園 A18 轉中南部', modes: ['機捷 18 分', '台灣高鐵'], duration: '56–118 分', fare: 'NT$35 + 高鐵', peakSlot: '11–17 落地轉乘', countries: ['🇭🇰', '🇸🇬', '🇲🇾', '🇺🇸'], note: '星馬港澳與自由行客最常落地直接轉高鐵往台中／台南／高雄' }
  ];

  const FOOD_ZONES_CATALOG = [
    {
      id: 'yongkang-food', name: '永康街美食圈（小籠包‧牛肉麵‧芒果冰）', city: '台北市大安區', region: 'north',
      station: '北捷東門站', walkMin: 2, peakHours: '11:30–14:30 ‧ 17:30–20:30',
      mustEat: ['鼎泰豐小籠包', '永康牛肉麵', '芒果雪花冰', '天津蔥抓餅'],
      countries: ['JP', 'KR', 'HK', 'US', 'SEA'], flags: ['🇯🇵', '🇰🇷', '🇭🇰', '🇺🇸'],
      spotId: 'yongkang-street', keywords: ['永康', 'yongkang', '鼎泰豐', 'din tai fung', '小籠包', '芒果冰'],
      googleQuery: 'Yongkang Street Food Taipei', igTag: '永康街美食', naverQuery: '대만 융캉제 맛집', tabelogQuery: '永康街 台北'
    },
    {
      id: 'raohe-food', name: '饒河街觀光夜市（米其林必比登一條街）', city: '台北市松山區', region: 'north',
      station: '台鐵／北捷松山站', walkMin: 3, peakHours: '18:00–23:00',
      mustEat: ['福州世祖胡椒餅', '陳董藥燉排骨', '臭豆腐', '地瓜球'],
      countries: ['JP', 'KR', 'US', 'HK', 'SEA'], flags: ['🇺🇸', '🇯🇵', '🇰🇷', '🇭🇰'],
      spotId: 'raohe-night-market', keywords: ['饒河', 'raohe', '胡椒餅', 'pepper bun'],
      googleQuery: 'Raohe Street Night Market Taipei', igTag: '饒河夜市', naverQuery: '대만 라오허제 야시장', tabelogQuery: '饒河街夜市 台北'
    },
    {
      id: 'shilin-food', name: '士林夜市（超大份量台式經典小吃）', city: '台北市士林區', region: 'north',
      station: '北捷劍潭站', walkMin: 4, peakHours: '17:30–23:30',
      mustEat: ['豪大大雞排', '大腸包小腸', '蚵仔煎', '愛玉冰'],
      countries: ['KR', 'JP', 'SEA', 'US'], flags: ['🇰🇷', '🇹🇭', '🇯🇵', '🇺🇸'],
      spotId: 'shilin-night-market', keywords: ['士林夜市', 'shilin', '雞排', '蚵仔煎'],
      googleQuery: 'Shilin Night Market Taipei', igTag: '士林夜市', naverQuery: '대만 스린 야시장', tabelogQuery: '士林夜市 台北'
    },
    {
      id: 'ningxia-food', name: '寧夏夜市（在地老饕與日客最愛小吃）', city: '台北市大同區', region: 'north',
      station: '北捷雙連／中山站', walkMin: 7, peakHours: '18:00–22:30',
      mustEat: ['劉芋仔蛋黃芋餅', '圓環邊蚵仔煎', '豬肝榮仔', '方家雞肉飯'],
      countries: ['JP', 'HK', 'KR', 'US'], flags: ['🇯🇵', '🇭🇰', '🇰🇷', '🇺🇸'],
      spotId: 'ningxia-night-market', keywords: ['寧夏', 'ningxia', '芋餅', '雞肉飯'],
      googleQuery: 'Ningxia Night Market Taipei', igTag: '寧夏夜市', naverQuery: '대만 닝샤 야시장', tabelogQuery: '寧夏夜市 台北'
    },
    {
      id: 'ximen-food', name: '西門町街頭小吃＆潮流餐飲圈', city: '台北市萬華區', region: 'north',
      station: '北捷西門站', walkMin: 2, peakHours: '12:00–23:00',
      mustEat: ['阿宗麵線', '老天祿滷味', '天天利滷肉飯', '黑糖珍奶'],
      countries: ['KR', 'HK', 'SEA', 'JP', 'US'], flags: ['🇰🇷', '🇭🇰', '🇹🇭', '🇸🇬'],
      spotId: 'ximending', keywords: ['西門', 'ximen', '阿宗麵線', 'ay-chung', '滷肉飯'],
      googleQuery: 'Ximending Street Food Taipei', igTag: '西門町美食', naverQuery: '대만 시먼딩 맛집', tabelogQuery: '西門町 グルメ 台北'
    },
    {
      id: 'fuhang-food', name: '阜杭豆漿＆台北傳統早點圈', city: '台北市中正區', region: 'north',
      station: '北捷善導寺站', walkMin: 1, peakHours: '06:00–11:30',
      mustEat: ['厚燒餅夾蛋油條', '鹹豆漿', '焦糖甜餅', '台式飯糰'],
      countries: ['JP', 'KR', 'HK', 'US'], flags: ['🇯🇵', '🇰🇷', '🇭🇰', '🇺🇸'],
      spotId: 'huashan-1914', keywords: ['阜杭', 'fuhang', '豆漿', 'soy milk', 'breakfast', '早餐', '油條'],
      googleQuery: 'Fuhang Soy Milk Taipei', igTag: '阜杭豆漿', naverQuery: '대만 푸항또우장', tabelogQuery: '阜杭豆漿 台北'
    },
    {
      id: 'dadaocheng-food', name: '大稻埕＆迪化街老派茶屋與古早味', city: '台北市大同區', region: 'north',
      station: '北捷北門／大橋頭站', walkMin: 8, peakHours: '11:00–19:30',
      mustEat: ['台灣高山烏龍茶屋', '永樂市場旗魚米粉', '大稻埕魯肉飯', '碼頭貨櫃精釀'],
      countries: ['JP', 'HK', 'US', 'KR'], flags: ['🇯🇵', '🇭🇰', '🇺🇸', '🇫🇷'],
      spotId: 'dadaocheng', keywords: ['大稻埕', '迪化街', 'dadaocheng', 'dihua', '烏龍茶', 'tea house'],
      googleQuery: 'Dadaocheng Dihua Street Food Tea Taipei', igTag: '大稻埕美食', naverQuery: '대만 다다오청 맛집', tabelogQuery: '迪化街 台北 カフェ'
    },
    {
      id: 'jiufen-food', name: '九份山城茶樓＆阿婆芋圓', city: '新北市瑞芳區', region: 'north',
      station: '台鐵瑞芳站轉公車', walkMin: 15, peakHours: '13:00–19:30',
      mustEat: ['阿妹茶樓高山茶席', '賴阿婆／阿柑姨芋圓', '草仔粿', '花生捲冰淇淋'],
      countries: ['JP', 'KR', 'SEA', 'US', 'HK'], flags: ['🇯🇵', '🇰🇷', '🇹🇭', '🇺🇸'],
      spotId: 'jiufen', keywords: ['九份', 'jiufen', '芋圓', '阿妹茶樓', 'taro ball'],
      googleQuery: 'Jiufen Old Street Tea House Food Taiwan', igTag: '九份美食', naverQuery: '대만 지우펀 맛집', tabelogQuery: '九份 茶藝館'
    },
    {
      id: 'keelung-food', name: '基隆廟口夜市（海港百年小吃總匯）', city: '基隆市仁愛區', region: 'north',
      station: '台鐵基隆站', walkMin: 7, peakHours: '16:30–23:30',
      mustEat: ['鼎邊趖', '營養三明治', '碳烤三明治', '泡泡冰與天婦羅'],
      countries: ['US', 'JP', 'HK'], flags: ['🇺🇸', '🇯🇵', '🇭🇰'],
      spotId: 'keelung-miaokou', keywords: ['基隆', 'keelung', '廟口', 'miaokou', '鼎邊趖'],
      googleQuery: 'Keelung Miaokou Night Market Food', igTag: '基隆廟口夜市', naverQuery: '대만 지룽 야시장', tabelogQuery: '基隆 廟口夜市'
    },
    {
      id: 'linjiang-food', name: '臨江街（通化）夜市（信義101 順遊宵夜）', city: '台北市大安區', region: 'north',
      station: '北捷信義安和站', walkMin: 5, peakHours: '18:00–23:30',
      mustEat: ['御品元冰火湯圓', '梁記滷味', '紅花鹽水雞', '現烤地瓜球'],
      countries: ['US', 'JP', 'HK', 'KR'], flags: ['🇺🇸', '🇯🇵', '🇭🇰', '🇰🇷'],
      spotId: 'taipei-101', keywords: ['臨江', '通化', 'linjiang', 'tonghua', '湯圓'],
      googleQuery: 'Linjiang Street Night Market Taipei', igTag: '通化夜市', naverQuery: '대만 린장제 야시장', tabelogQuery: '臨江街夜市 台北'
    },
    {
      id: 'boba-cafe-food', name: '台北手搖珍珠奶茶＆精品咖啡聚落', city: '台北市中山／東區／公館', region: 'north',
      station: '北捷中山／忠孝復興／公館站', walkMin: 4, peakHours: '13:00–21:00',
      mustEat: ['黑糖珍珠鮮奶', '四季春珍波椰', '台灣阿里山手沖咖啡', '鳳梨酥伴手禮'],
      countries: ['JP', 'KR', 'US', 'SEA', 'HK'], flags: ['🇯🇵', '🇰🇷', '🇺🇸', '🇹🇭'],
      spotId: 'huashan-1914', keywords: ['boba', 'bubble tea', '珍珠奶茶', '珍奶', 'coffee', 'cafe', '咖啡', '鳳梨酥', 'pineapple cake'],
      googleQuery: 'Best Bubble Tea and Coffee Taipei Taiwan', igTag: '台北咖啡廳', naverQuery: '대만 버블티 카페', tabelogQuery: '台北 タピオカ カフェ'
    },
    {
      id: 'tainan-guohua-food', name: '台南國華街＆保安路（台灣美食之都）', city: '台南市中西區', region: 'central_south',
      station: '台鐵台南站轉公車', walkMin: 10, peakHours: '09:00–20:30',
      mustEat: ['現沖溫體牛肉湯', '小卷米粉', '碗粿＆春捲', '白糖粿與古早味豆花'],
      countries: ['JP', 'HK', 'US', 'SEA'], flags: ['🇯🇵', '🇭🇰', '🇺🇸', '🇸🇬'],
      spotId: 'shennong-guohua', keywords: ['台南', 'tainan', '國華街', '牛肉湯', '小卷米粉', '碗粿'],
      googleQuery: 'Guohua Street Food Tainan Taiwan', igTag: '台南美食', naverQuery: '대만 타이난 맛집', tabelogQuery: '台南 國華街 グルメ'
    }
  ];

  const STAY_ZONES_CATALOG = [
    {
      id: 'stay-ximen', name: '西門町潮流住宿核心圈', city: '台北市萬華區', region: 'north',
      airportTime: '機捷＋轉乘約 45 分', station: '北捷西門站', priceTier: '$$（高 CP 值商旅密集）',
      countries: ['KR', 'HK', 'SEA', 'JP', 'US'], flags: ['🇰🇷', '🇭🇰', '🇹🇭', '🇸🇬'],
      highlights: ['夜生活與宵夜最便利', '步行抵 965 九份公車', '日韓泰客首選首站'],
      spotId: 'ximending', keywords: ['ximen', '西門', 'hotel', 'hostel'],
      googleQuery: 'Hotels near Ximending Taipei', bookingQuery: 'Ximending Taipei'
    },
    {
      id: 'stay-taipei-main', name: '台北車站／京站交通樞紐區', city: '台北市中正／大同區', region: 'north',
      airportTime: '機捷直達 35 分', station: '台北車站／機捷 A1', priceTier: '$$–$$$',
      countries: ['JP', 'HK', 'US', 'SEA', 'KR'], flags: ['🇯🇵', '🇭🇰', '🇺🇸', '🇸🇬'],
      highlights: ['直達機場捷運免搬行李', '高鐵台鐵環島轉乘最省時', 'A1 市區預辦登機超方便'],
      spotId: 'cks-memorial', keywords: ['taipei main', '台北車站', 'q square', '京站'],
      googleQuery: 'Hotels near Taipei Main Station', bookingQuery: 'Taipei Main Station'
    },
    {
      id: 'stay-zhongshan', name: '中山南西精品＆日系飯店區', city: '台北市中山區', region: 'north',
      airportTime: '機捷＋轉乘約 45 分', station: '北捷中山站', priceTier: '$$$（質感精品商旅）',
      countries: ['JP', 'KR', 'HK'], flags: ['🇯🇵', '🇰🇷', '🇭🇰'],
      highlights: ['日語友善五星與商旅最多', '步行寧夏夜市與文創小店', '環境整潔治安極佳'],
      spotId: 'ningxia-night-market', keywords: ['zhongshan', '中山', '大倉', '晶華', '老爺'],
      googleQuery: 'Hotels near Zhongshan MRT Taipei', bookingQuery: 'Zhongshan District Taipei'
    },
    {
      id: 'stay-xinyi', name: '信義區／台北 101 頂級五星帶', city: '台北市信義區', region: 'north',
      airportTime: '約 50 分（車程／機捷轉紅線）', station: '北捷台北101／市政府站', priceTier: '$$$$（國際五星地標）',
      countries: ['US', 'JP', 'SEA', 'HK'], flags: ['🇺🇸', '🇪🇺', '🇯🇵', '🇸🇬'],
      highlights: ['窗景直視台北 101', '歐美高端與商務旅客首選', '緊鄰微風南山與象山'],
      spotId: 'taipei-101', keywords: ['xinyi', 'taipei 101', '信義', 'w taipei', 'grand hyatt'],
      googleQuery: 'Luxury Hotels Xinyi Taipei 101', bookingQuery: 'Xinyi District Taipei'
    },
    {
      id: 'stay-daan-dongmen', name: '東門／大安靜巷設計旅店', city: '台北市大安區', region: 'north',
      airportTime: '約 50 分', station: '北捷東門／忠孝新生／忠孝復興站', priceTier: '$$$',
      countries: ['JP', 'US', 'HK', 'KR', 'SEA'], flags: ['🇯🇵', '🇺🇸', '🇭🇰', '🇸🇬'],
      highlights: ['下樓即享永康街美食與華山文創', '靜巷精品設計與日系獨立浴缸飯店', '鄰近大安森林公園與東區咖啡圈'],
      spotId: 'yongkang-street', keywords: ['daan', 'dongmen', '大安', '東門', '永康', '格拉斯麗', '金普頓'],
      googleQuery: 'Boutique Hotels Daan Dongmen Taipei', bookingQuery: 'Daan District Taipei'
    },
    {
      id: 'stay-dadaocheng', name: '大稻埕／北門老宅設計旅店區', city: '台北市大同／中正區', region: 'north',
      airportTime: '機捷 A1 步行 5–8 分（約 42 分）', station: '北捷北門站／大橋頭站／機捷 A1', priceTier: '$$–$$$',
      countries: ['US', 'EU', 'JP', 'HK', 'SEA'], flags: ['🇺🇸', '🇯🇵', '🇭🇰', '🇪🇺'],
      highlights: ['步行串聯迪化街、大稻埕碼頭與機捷 A1', '荷蘭潮牌世民酒店與百年閩南老宅旅宿', '文青攝影師與數位遊牧最愛街區'],
      spotId: 'dadaocheng', keywords: ['dadaocheng', 'beimen', '大稻埕', '迪化街', '北門', 'citizenm'],
      googleQuery: 'Boutique Hotels Dadaocheng Beimen Taipei', bookingQuery: 'Dadaocheng Taipei'
    },
    {
      id: 'stay-beitou', name: '北投溫泉湯屋度假飯店區', city: '台北市北投區', region: 'north',
      airportTime: '約 65 分', station: '北捷新北投站', priceTier: '$$$–$$$$（溫泉一泊二食）',
      countries: ['JP', 'HK', 'KR', 'SEA'], flags: ['🇭🇰', '🇯🇵', '🇰🇷', '🇸🇬'],
      highlights: ['房內白磺溫泉私人湯池', '日式庭園與秋冬泡湯首選', '搭捷運輕鬆往返市區與淡水'],
      spotId: 'beitou', keywords: ['beitou', '北投', '溫泉飯店', 'hot spring hotel', '加賀屋', '麗禧'],
      googleQuery: 'Hot Spring Resorts Beitou Taipei', bookingQuery: 'Beitou Taipei'
    },
    {
      id: 'stay-jiufen', name: '九份山城海景特色民宿', city: '新北市瑞芳區', region: 'north',
      airportTime: '約 85–95 分', station: '台鐵瑞芳站轉公車 15 分', priceTier: '$$–$$$',
      countries: ['JP', 'KR', 'US', 'HK'], flags: ['🇯🇵', '🇰🇷', '🇺🇸', '🇭🇰'],
      highlights: ['獨享團客散去後的紅燈籠夜景', '清晨無人群海景露台', '體驗山城石階慢旅'],
      spotId: 'jiufen', keywords: ['jiufen', '九份', '民宿', 'minsu', 'guesthouse'],
      googleQuery: 'Jiufen Sea View B&B Guesthouse Taiwan', bookingQuery: 'Jiufen Taiwan'
    },
    {
      id: 'stay-taoyuan-qingpu', name: '桃園青埔／機場過境飯店區', city: '桃園市大園／中壢區', region: 'north',
      airportTime: '機捷僅 15–18 分', station: '高鐵桃園站 A18／機場航廈', priceTier: '$$–$$$',
      countries: ['US', 'JP', 'KR', 'SEA', 'HK'], flags: ['🇭🇰', '🇸🇬', '🇯🇵', '🇺🇸'],
      highlights: ['早班機與紅眼班機零壓力過境', '步行逛華泰名品城與 Xpark', '直轉高鐵南下最流暢'],
      spotId: 'taoyuan-airport', keywords: ['taoyuan airport', 'qingpu', '青埔', 'novotel', 'cozzi', '和逸', '過境'],
      googleQuery: 'Hotels near Taoyuan International Airport Qingpu', bookingQuery: 'Taoyuan Airport'
    },
    {
      id: 'stay-taichung-fengjia', name: '台中逢甲夜市／草悟道商圈', city: '台中市西屯／西區', region: 'central_south',
      airportTime: '機捷＋高鐵約 70 分', station: '高鐵台中站／台中捷運', priceTier: '$$',
      countries: ['HK', 'SEA', 'KR', 'JP'], flags: ['🇭🇰', '🇸🇬', '🇲🇾', '🇰🇷'],
      highlights: ['星馬港澳自由行人氣超高', '前往日月潭與清境最佳據點', '文青飯店設計感強且空間大'],
      spotId: 'fengjia-night-market', keywords: ['taichung', '逢甲', '草悟道', '台中', '碧根'],
      googleQuery: 'Hotels Fengjia and West District Taichung', bookingQuery: 'Taichung Taiwan'
    },
    {
      id: 'stay-tainan-westcentral', name: '台南中西區百年老屋民宿圈', city: '台南市中西區', region: 'central_south',
      airportTime: '高鐵約 105 分＋接駁', station: '台鐵台南站', priceTier: '$$–$$$',
      countries: ['JP', 'HK', 'US'], flags: ['🇯🇵', '🇭🇰', '🇺🇸'],
      highlights: ['日本文青與攝影師最愛老宅旅宿', '步行遍吃國華街與赤崁古蹟', '夜間神農街酒吧氛圍獨特'],
      spotId: 'shennong-guohua', keywords: ['tainan', '台南', '神農街', '安平', '友愛街'],
      googleQuery: 'Old House B&B Hotels West Central Tainan', bookingQuery: 'Tainan Taiwan'
    },
    {
      id: 'stay-kaohsiung-pier2', name: '高雄駁二／美麗島港灣飯店帶', city: '高雄市鹽埕／前鎮／新興區', region: 'central_south',
      airportTime: '小港機場高捷 15 分（或高鐵左營 20 分）', station: '高捷三多商圈／美麗島／鹽埕埔站', priceTier: '$$–$$$',
      countries: ['HK', 'JP', 'SEA', 'US'], flags: ['🇭🇰', '🇸🇬', '🇯🇵', '🇺🇸'],
      highlights: ['輕軌串聯駁二大港橋與亞灣洲際', '五星港景房價較台北更親民', '前往墾丁與旗津門戶'],
      spotId: 'pier-2', keywords: ['kaohsiung', '高雄', '駁二', '美麗島', '愛河', '洲際'],
      googleQuery: 'Hotels near Pier-2 and Asia New Bay Kaohsiung', bookingQuery: 'Kaohsiung Taiwan'
    }
  ];

  const GOOGLE_SUGGEST_FALLBACK = [
    {
      code: 'JP', flag: '🇯🇵', label: '日本旅客熱搜', lang: 'ja',
      items: [
        { term: '台北 夜市 おすすめ', zh: '台北夜市推薦', category: 'food' },
        { term: '九份 行き方 バス 965', zh: '九份交通方式 965 公車', category: 'scenic' },
        { term: '台北 ホテル 日本語 中山', zh: '台北中山區日語友善飯店', category: 'stay' },
        { term: '永康街 小籠包 マンゴーかき氷', zh: '永康街小籠包與芒果冰', category: 'food' },
        { term: '台北駅 ホテル おすすめ', zh: '台北車站周邊住宿推薦', category: 'stay' },
        { term: '台湾 朝ごはん 阜杭豆漿', zh: '台灣早餐阜杭豆漿攻略', category: 'food' }
      ]
    },
    {
      code: 'KR', flag: '🇰🇷', label: '韓國旅客熱搜', lang: 'ko',
      items: [
        { term: '대만 예스진지 버스투어', zh: '台灣野柳‧十分‧九份一日遊', category: 'scenic' },
        { term: '타이베이 시먼딩 호텔 추천', zh: '台北西門町住宿飯店推薦', category: 'stay' },
        { term: '타이베이 라오허제 야시장 맛집', zh: '台北饒河夜市必吃美食', category: 'food' },
        { term: '타이베이 공항철도 시간표', zh: '桃園機場捷運時刻與交通', category: 'transit' },
        { term: '베이터우 온천 호텔 예약', zh: '北投溫泉飯店訂房推薦', category: 'stay' },
        { term: '융캉제 딘타이펑 우육면', zh: '永康街鼎泰豐與牛肉麵', category: 'food' }
      ]
    },
    {
      code: 'US', flag: '🇺🇸', label: '歐美英語圈熱搜', lang: 'en',
      items: [
        { term: 'best night market in taipei', zh: '台北最推薦夜市排行', category: 'food' },
        { term: 'where to stay in taipei first time', zh: '初次訪台北最佳住宿區域', category: 'stay' },
        { term: 'taipei to jiufen day trip bus', zh: '台北往九份公車一日遊', category: 'scenic' },
        { term: 'taipei 101 elephant mountain sunset', zh: '象山步道拍台北101夕陽夜景', category: 'scenic' },
        { term: 'ximending vs xinyi hotel taipei', zh: '西門町與信義區飯店比較', category: 'stay' },
        { term: 'taipei beef noodle soup street food', zh: '台北牛肉麵與街頭小吃攻略', category: 'food' }
      ]
    },
    {
      code: 'TH', flag: '🇹🇭', label: '泰國旅客熱搜', lang: 'th',
      items: [
        { term: 'ที่พัก ซีเหมินติง ไทเป', zh: '台北西門町人氣住宿推薦', category: 'stay' },
        { term: 'จิ่วเฟิ่น ซื่อเฟิ่น วิธีไป', zh: '九份與十分老街自由行交通', category: 'scenic' },
        { term: 'วัดหลงซาน ไทเป ขอพร', zh: '台北龍山寺祈福參拜指南', category: 'scenic' },
        { term: 'ตลาดกลางคืน ไทเป ของกิน', zh: '台北夜市必吃人氣小吃', category: 'food' },
        { term: 'โรงแรมใกล้ Taipei Main Station', zh: '台北車站附近便利飯店', category: 'stay' },
        { term: 'ชานมไข่มุก ไทเป ร้านดัง', zh: '台北必喝珍珠奶茶名店', category: 'food' }
      ]
    },
    {
      code: 'VN', flag: '🇻🇳', label: '越南旅客熱搜', lang: 'vi',
      items: [
        { term: 'kinh nghiệm du lịch đài bắc tự túc', zh: '台北自由行完整攻略', category: 'scenic' },
        { term: 'khách sạn tây môn đình đài bắc', zh: '台北西門町高評價飯店', category: 'stay' },
        { term: 'chợ đêm sĩ lâm đài bắc ăn gì', zh: '台北士林夜市必吃美食', category: 'food' },
        { term: 'cửu phần thập phần đài loan', zh: '台灣九份與十分山城之旅', category: 'scenic' },
        { term: 'đài bắc 101 vé tham quan', zh: '台北101觀景台參觀資訊', category: 'scenic' },
        { term: 'đặt phòng khách sạn đài trung', zh: '台中熱門旅宿推薦', category: 'stay' }
      ]
    }
  ];

  // Wikimedia REST API 原生支援 CORS，用於在快照尚無 wikiTrends 時前端即時拉取真實 14 天瀏覽量
  const WIKI_TRENDS_SPEC = [
    { id: 'taipei-101', name: '台北 101', category: '地標', titles: { en: 'Taipei_101', ja: '台北101', ko: '타이베이_101', th: 'ไทเป_101', vi: 'Đài_Bắc_101' } },
    { id: 'jiufen', name: '九份老街', category: '景點', titles: { en: 'Jiufen', ja: '九份', ko: '지우펀', th: 'จิ่วเฟิ่น', vi: 'Cửu_Phần' } },
    { id: 'ximending', name: '西門町', category: '商圈', titles: { en: 'Ximending', ja: '西門町', ko: '시먼딩', th: 'ซีเหมินติง', vi: 'Tây_Môn_Đình' } },
    { id: 'shilin-night-market', name: '士林夜市', category: '飲食', titles: { en: 'Shilin_Night_Market', ja: '士林夜市', ko: '스린_야시장', vi: 'Chợ_đêm_Sĩ_Lâm' } },
    { id: 'sun-moon-lake', name: '日月潭', category: '景點', titles: { en: 'Sun_Moon_Lake', ja: '日月潭', ko: '르웨탄', th: 'ทะเลสาบสุริยันจันทรา', vi: 'Hồ_Nhật_Nguyệt' } },
    { id: 'taroko', name: '太魯閣國家公園', category: '景點', titles: { en: 'Taroko_National_Park', ja: '太魯閣国家公園', ko: '타이루거_국가공원', vi: 'Vườn_quốc_gia_Thái_Lỗ_Các' } },
    { id: 'bubble-tea', name: '珍珠奶茶／台灣美食', category: '飲食', titles: { en: 'Bubble_tea', ja: 'タピオカティー', ko: '버블티', th: 'ชานมไข่มุก', vi: 'Trà_sữa_trân_châu' } },
    { id: 'tamsui', name: '淡水／北投北台灣', category: '景點', titles: { en: 'Tamsui_District', ja: '淡水区', ko: '단수이구', vi: 'Đạm_Thủy' } }
  ];

  const _clientIntelCache = {
    weather: null,
    weatherFetchedAt: 0,
    wikiTrends: null,
    wikiFetchedAt: 0
  };

  async function fetchLiveTaipeiWeather() {
    if (_clientIntelCache.weather && Date.now() - _clientIntelCache.weatherFetchedAt < 15 * 60 * 1000) {
      return _clientIntelCache.weather;
    }
    const w = await fetchSpotWeather({ lat: 25.0330, lon: 121.5654 });
    if (!w) return null;
    const isRainy = (w.rainProb !== null && w.rainProb >= 55) || /雨|雷/.test(w.label);
    const enriched = {
      tempC: w.temp,
      feelsLikeC: w.feels,
      humidity: w.humidity,
      rainProb: w.rainProb,
      icon: w.icon,
      label: w.label,
      isRainy,
      impact: isRainy
        ? '台北降雨機率偏高，外國旅客明顯轉往室內與有遮蔽動線（台北101、地下街、故宮、西門町商場、茶屋咖啡館）'
        : '台北天候適合戶外漫步，九份山城、象山夕陽、淡水河岸與各大露天夜市動線暢旺',
      isLive: true
    };
    _clientIntelCache.weather = enriched;
    _clientIntelCache.weatherFetchedAt = Date.now();
    return enriched;
  }

  async function fetchLiveWikiTrendsClient() {
    if (_clientIntelCache.wikiTrends && Date.now() - _clientIntelCache.wikiFetchedAt < 30 * 60 * 1000) {
      return _clientIntelCache.wikiTrends;
    }
    try {
      const endDate = new Date(Date.now() - 86400 * 1000);
      const startDate = new Date(endDate.getTime() - 13 * 86400 * 1000);
      const fmtYmd = (d) => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
      const sStr = fmtYmd(startDate);
      const eStr = fmtYmd(endDate);

      const tasks = [];
      for (let i = 0; i < WIKI_TRENDS_SPEC.length; i++) {
        const spec = WIKI_TRENDS_SPEC[i];
        const langs = Object.entries(spec.titles);
        for (let j = 0; j < langs.length; j++) {
          const [lang, title] = langs[j];
          tasks.push({ specId: spec.id, lang, title });
        }
      }

      const results = await Promise.allSettled(
        tasks.map(async (t) => {
          const url = `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/${t.lang}.wikipedia/all-access/user/${encodeURIComponent(t.title)}/daily/${sStr}/${eStr}`;
          const resp = await fetchWithTimeout(url, { method: 'GET' }, 8500);
          if (!resp.ok) return null;
          const d = await resp.json();
          const items = Array.isArray(d.items) ? d.items : [];
          if (items.length === 0) return null;
          const mid = Math.floor(items.length / 2);
          let prev7 = 0;
          let cur7 = 0;
          for (let k = 0; k < items.length; k++) {
            const v = Number(items[k].views) || 0;
            if (k < mid) prev7 += v;
            else cur7 += v;
          }
          return { specId: t.specId, lang: t.lang, cur7, prev7 };
        })
      );

      const aggMap = new Map(WIKI_TRENDS_SPEC.map((s) => [s.id, {
        id: s.id, name: s.name, category: s.category,
        views7d: 0, prev7d: 0, byLang: { ja: 0, ko: 0, en: 0, th: 0, vi: 0 }
      }]));

      let anyOk = false;
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        if (r.status === 'fulfilled' && r.value) {
          anyOk = true;
          const row = aggMap.get(r.value.specId);
          if (row) {
            row.views7d += r.value.cur7;
            row.prev7d += r.value.prev7;
            row.byLang[r.value.lang] = (row.byLang[r.value.lang] || 0) + r.value.cur7;
          }
        }
      }
      if (!anyOk) return null;

      const list = Array.from(aggMap.values())
        .filter((r) => r.views7d > 0)
        .map((r) => {
          const growthPct = r.prev7d > 0 ? Math.round(((r.views7d - r.prev7d) / r.prev7d) * 1000) / 10 : 0;
          return { ...r, growthPct, isLive: true };
        })
        .sort((a, b) => b.views7d - a.views7d);

      _clientIntelCache.wikiTrends = list;
      _clientIntelCache.wikiFetchedAt = Date.now();
      return list;
    } catch (_) {
      return null;
    }
  }

  function normalizeCountryCodeToFilter(raw) {
    const c = String(raw || '').trim().toUpperCase();
    if (!c) return 'OTHER';
    if (c === 'JP' || c === 'JPN' || c === 'JA' || c.includes('日本') || c.includes('JAPAN')) return 'JP';
    if (c === 'KR' || c === 'KOR' || c === 'KO' || c.includes('韓國') || c.includes('KOREA')) return 'KR';
    if (c === 'HK' || c === 'MO' || c === 'HKG' || c === 'MAC' || c.includes('香港') || c.includes('澳門') || c.includes('港澳')) return 'HK';
    if (c === 'TH' || c === 'THA' || c.includes('泰國') || c.includes('THAI')) return 'TH';
    if (c === 'VN' || c === 'VNM' || c === 'VI' || c.includes('越南') || c.includes('VIET')) return 'VN';
    if (c === 'SG' || c === 'SGP' || c.includes('新加坡')) return 'SG';
    if (c === 'MY' || c === 'MYS' || c.includes('馬來西亞')) return 'MY';
    if (c === 'PH' || c === 'PHL' || c.includes('菲律賓')) return 'PH';
    if (c === 'ID' || c === 'IDN' || c.includes('印尼')) return 'ID';
    if (c === 'SGMY' || c === 'KH' || c === 'BN' || c === 'LA' || c === 'MM') return 'SGMY';
    if (['US', 'USA', 'CA', 'CAN', 'GB', 'UK', 'FR', 'DE', 'NL', 'IT', 'AT', 'CH', 'ES', 'CZ', 'TR', 'AE', 'QA', 'AU', 'NZ', 'EU', 'EN'].includes(c) || c.includes('美') || c.includes('歐') || c.includes('加') || c.includes('澳')) return 'US';
    return c;
  }

  function countryCodeToMeta(code) {
    const map = {
      JP: { flag: '🇯🇵', name: '日本' },
      KR: { flag: '🇰🇷', name: '韓國' },
      HK: { flag: '🇭🇰', name: '香港／澳門' },
      US: { flag: '🇺🇸', name: '歐美長程' },
      TH: { flag: '🇹🇭', name: '泰國' },
      VN: { flag: '🇻🇳', name: '越南' },
      SG: { flag: '🇸🇬', name: '新加坡' },
      MY: { flag: '🇲🇾', name: '馬來西亞' },
      PH: { flag: '🇵🇭', name: '菲律賓' },
      ID: { flag: '🇮🇩', name: '印尼' },
      SGMY: { flag: '🇸🇬🇲🇾', name: '新馬' }
    };
    return map[code] || { flag: '🌏', name: code || '其他地區' };
  }

  function normalizeIntelPayload(rawIntel, posts, spotStatsMap) {
    const src = rawIntel && typeof rawIntel === 'object' ? rawIntel : {};
    const currentSlotId = getCurrentTaiwanSlotId();
    const currentSlotObj = NORTH_TIME_SLOTS.find((s) => s.id === currentSlotId) || NORTH_TIME_SLOTS[3];

    // 1. 台北即時天氣
    const rawW = src.taipeiWeather || src.weather || _clientIntelCache.weather || null;
    let taipeiWeather = null;
    if (rawW && typeof rawW === 'object') {
      const tempC = Number(rawW.tempC ?? rawW.temp ?? rawW.temperature ?? rawW.temperature_2m);
      const rainProb = rawW.rainProb ?? rawW.rainProbPct ?? rawW.precipProb ?? rawW.precipitationProbability;
      const wmo = describeWmoWeather(rawW.weatherCode ?? rawW.code ?? 1);
      const isRainy = typeof rawW.isRainy === 'boolean'
        ? rawW.isRainy
        : (Number(rainProb || 0) >= 55 || Number(rawW.weatherCode ?? rawW.code ?? 0) >= 51);
      taipeiWeather = {
        tempC: Number.isFinite(tempC) ? Math.round(tempC * 10) / 10 : null,
        humidity: Number.isFinite(Number(rawW.humidity ?? rawW.humidityPct)) ? Math.round(Number(rawW.humidity ?? rawW.humidityPct)) : null,
        rainProb: rainProb !== undefined && rainProb !== null && Number.isFinite(Number(rainProb)) ? Math.round(Number(rainProb)) : null,
        icon: rawW.icon || wmo.icon,
        label: rawW.conditionLabel || rawW.label || rawW.condition || rawW.description || wmo.label,
        isRainy,
        impact: rawW.indoorShiftHint || rawW.impact || rawW.advice || rawW.mobilityImpact || rawW.note || (isRainy
          ? '台北降雨偏高，外國旅人動線轉向室內商場、地下街、博物館與捷運共構餐飲'
          : '台北天候舒適，戶外老街、山城夕照與露天夜市動線暢旺'),
        isLive: Boolean(rawW.ok !== false && rawW.isLive !== false && Number.isFinite(tempC))
      };
    }

    // 2. 航班情報 (TPE / TSA)
    const rawF = src.flights && typeof src.flights === 'object' ? src.flights : {};
    const normFlightItem = (it, dir) => {
      if (!it || typeof it !== 'object') return null;
      const cc = normalizeCountryCodeToFilter(it.countryCode || it.country || it.originCountry || it.destCountry || '');
      const cm = countryCodeToMeta(cc);
      const airport = String(it.twAirport || it.airport || (dir === 'in' ? (it.destIata || it.destAirport || it.toAirport || 'TPE') : (it.originIata || it.originAirport || it.fromAirport || 'TPE'))).toUpperCase();
      const etaNum = Number(it.etaMin);
      const etaLabel = Number.isFinite(etaNum)
        ? (etaNum <= 2 ? '已落地／進場中' : `約 ${Math.round(etaNum)} 分落地`)
        : '';
      const delayRaw = it.delayMin;
      const delayMin = (delayRaw !== null && delayRaw !== undefined && Number.isFinite(Number(delayRaw))) ? Math.round(Number(delayRaw)) : null;
      return {
        flightNo: String(it.flightNo || it.flight || it.callsign || it.iata || 'INTL').trim(),
        airline: String(it.airline || it.carrier || '').trim(),
        city: String(dir === 'in' ? (it.originName || it.remoteName || it.originCity || it.fromCity || it.origin || it.city || cm.name) : (it.destName || it.remoteName || it.destCity || it.toCity || it.destination || it.city || cm.name)).trim(),
        remoteAirport: String(it.remoteIata || (dir === 'in' ? (it.originIata || it.originAirport || it.fromAirport || '') : (it.destIata || it.destAirport || it.toAirport || ''))).toUpperCase(),
        twAirport: ['TPE', 'TSA', 'KHH', 'RMQ'].includes(airport) ? airport : 'TPE',
        countryCode: cc,
        countryName: String(it.countryName || cm.name),
        flag: String(it.flag || cm.flag),
        scheduledTime: String(it.scheduledTime || '').trim(),
        estimatedTime: String(it.estimatedTime || it.etaTaiwan || it.etdTaiwan || '').trim(),
        effectiveMs: Number.isFinite(Number(it.effectiveMs)) ? Number(it.effectiveMs) : null,
        delayMin,
        terminal: String(it.terminal || '').trim(),
        gate: String(it.gate || '').trim(),
        aircraft: String(it.aircraft || '').trim(),
        baggageCarousel: String(it.baggageCarousel || '').trim(),
        checkInCounter: String(it.checkInCounter || '').trim(),
        altFt: Number.isFinite(Number(it.altFt)) ? Math.round(Number(it.altFt)) : 0,
        etaMin: Number.isFinite(etaNum) ? Math.round(etaNum) : null,
        radarLive: Boolean(it.radarLive),
        dataSource: String(it.dataSource || (it.radarLive ? 'radar' : 'official')),
        timeStr: String(it.estimatedTime || it.etaTaiwan || it.etdTaiwan || it.eta || it.etd || it.time || it.scheduledTime || etaLabel || '').trim(),
        status: String(it.statusText || it.status || (dir === 'in' ? '進場中' : '離場中')).trim(),
        mrtWindow: String(it.customsWindowLabel || it.mrtWindow || it.airportMrtWindow || it.transitWindow || '').trim(),
        taipeiWindow: String(it.cityArrivalLabel || it.taipeiWindow || it.taipeiArrivalWindow || it.cityWindow || '').trim()
      };
    };

    const arrivals = (Array.isArray(rawF.inboundList) ? rawF.inboundList : (Array.isArray(rawF.arrivals) ? rawF.arrivals : (Array.isArray(rawF.inbound) ? rawF.inbound : [])))
      .map((x) => normFlightItem(x, 'in')).filter(Boolean);
    const departures = (Array.isArray(rawF.outboundList) ? rawF.outboundList : (Array.isArray(rawF.departures) ? rawF.departures : (Array.isArray(rawF.outbound) ? rawF.outbound : [])))
      .map((x) => normFlightItem(x, 'out')).filter(Boolean);
    const rawTimeline = Array.isArray(rawF.upcomingTimeline) ? rawF.upcomingTimeline : [];
    const upcomingTimeline = rawTimeline.map((x) => {
      const dir = x.dir === 'out' ? 'out' : 'in';
      const base = normFlightItem(x, dir);
      return base ? { ...base, dir, remoteName: String(x.remoteName || base.city) } : null;
    }).filter(Boolean);
    const flightsIsLive = Boolean(rawF.ok || rawF.isLive || arrivals.length > 0 || departures.length > 0);

    // 計算各國出入境分佈
    const countryFlightMap = new Map();
    const rawByCountry = Array.isArray(rawF.byCountry) ? rawF.byCountry : (Array.isArray(rawF.countryDistribution) ? rawF.countryDistribution : []);
    for (let i = 0; i < rawByCountry.length; i++) {
      const r = rawByCountry[i];
      const cc = normalizeCountryCodeToFilter(r.code || r.countryCode || r.country || r.name);
      const cm = countryCodeToMeta(cc);
      const prev = countryFlightMap.get(cc) || { code: cc, flag: r.flag || cm.flag, name: r.name || r.countryName || cm.name, arrivals: 0, departures: 0 };
      prev.arrivals += Number(r.arrivals ?? r.inbound ?? 0) || 0;
      prev.departures += Number(r.departures ?? r.outbound ?? 0) || 0;
      countryFlightMap.set(cc, prev);
    }
    if (countryFlightMap.size === 0 && (arrivals.length > 0 || departures.length > 0)) {
      arrivals.forEach((f) => {
        const prev = countryFlightMap.get(f.countryCode) || { code: f.countryCode, flag: f.flag, name: f.countryName, arrivals: 0, departures: 0 };
        prev.arrivals += 1;
        countryFlightMap.set(f.countryCode, prev);
      });
      departures.forEach((f) => {
        const prev = countryFlightMap.get(f.countryCode) || { code: f.countryCode, flag: f.flag, name: f.countryName, arrivals: 0, departures: 0 };
        prev.departures += 1;
        countryFlightMap.set(f.countryCode, prev);
      });
    }
    const flightByCountry = Array.from(countryFlightMap.values())
      .sort((a, b) => (b.arrivals + b.departures) - (a.arrivals + a.departures));

    const topInC = flightByCountry.slice().sort((a, b) => b.arrivals - a.arrivals)[0] || null;
    const topOutC = flightByCountry.slice().sort((a, b) => b.departures - a.departures)[0] || null;
    const rawFSum = rawF.summary && typeof rawF.summary === 'object' ? rawF.summary : {};
    const flightSummary = {
      isLive: flightsIsLive,
      arrivalsCount: Number(rawF.inboundCount ?? rawFSum.arrivalsCount ?? rawFSum.inboundCount ?? arrivals.length) || 0,
      departuresCount: Number(rawF.outboundCount ?? rawFSum.departuresCount ?? rawFSum.outboundCount ?? departures.length) || 0,
      tpeArrivals: Number(rawF.byAirport?.TPE?.inbound ?? rawFSum.tpeArrivals ?? arrivals.filter((x) => x.twAirport === 'TPE').length) || 0,
      tsaArrivals: Number(rawF.byAirport?.TSA?.inbound ?? rawFSum.tsaArrivals ?? arrivals.filter((x) => x.twAirport === 'TSA').length) || 0,
      khhArrivals: Number(rawF.byAirport?.KHH?.inbound ?? arrivals.filter((x) => x.twAirport === 'KHH').length) || 0,
      rmqArrivals: Number(rawF.byAirport?.RMQ?.inbound ?? arrivals.filter((x) => x.twAirport === 'RMQ').length) || 0,
      tpeDepartures: Number(rawF.byAirport?.TPE?.outbound ?? rawFSum.tpeDepartures ?? departures.filter((x) => x.twAirport === 'TPE').length) || 0,
      tsaDepartures: Number(rawF.byAirport?.TSA?.outbound ?? rawFSum.tsaDepartures ?? departures.filter((x) => x.twAirport === 'TSA').length) || 0,
      khhDepartures: Number(rawF.byAirport?.KHH?.outbound ?? departures.filter((x) => x.twAirport === 'KHH').length) || 0,
      rmqDepartures: Number(rawF.byAirport?.RMQ?.outbound ?? departures.filter((x) => x.twAirport === 'RMQ').length) || 0,
      topInboundLabel: rawFSum.topInboundCountry || (topInC && topInC.arrivals > 0 ? `${topInC.flag} ${topInC.name} (${topInC.arrivals} 班)` : '🇯🇵 日本／🇰🇷 韓國為主'),
      topOutboundLabel: rawFSum.topOutboundCountry || (topOutC && topOutC.departures > 0 ? `${topOutC.flag} ${topOutC.name} (${topOutC.departures} 班)` : '🇭🇰 港澳／🇯🇵 日本為主'),
      sourceLabel: rawF.source || rawFSum.sourceLabel || rawF.sourceLabel || (flightsIsLive ? '全台 4 大國際機場即時航班遙測 (TPE/TSA/KHH/RMQ)' : '時段基準參考（待後端即時航班引擎同步）')
    };

    const rawSurge = Array.isArray(rawF.airportTransitSurge) ? rawF.airportTransitSurge : (Array.isArray(rawF.transitSurge) ? rawF.transitSurge : []);
    const topFlagsNow = flightByCountry.slice(0, 4).map((c) => c.flag);
    const defaultFlags = topFlagsNow.length > 0 ? topFlagsNow : ['🇯🇵', '🇰🇷', '🇭🇰', '🇺🇸'];
    const isPeakInSlot = ['12-15', '15-18', '18-22'].includes(currentSlotId);
    const clientOps = getTaiwanTransitOps(Date.now());
    const airportTransitSurge = rawSurge.length >= 3
      ? rawSurge.slice(0, 4).map((c, idx) => {
          const hubId = c.hubId || c.id || `surge_${idx}`;
          let title = c.hubName || c.title || c.station || c.stationName || '機場聯外車站';
          let role = c.direction || c.role || c.subtitle || '';
          let windowTxt = c.window || c.timeWindow || c.peakWindow || currentSlotObj.label;
          let level = String(c.surgeLevel || c.level || c.heatLevel || 'medium').toLowerCase();
          let levelLabel = c.surgeLabel || c.levelLabel || c.statusLabel || (c.surgeLevel === 'high' ? '湧入尖峰' : '穩定進站');
          let note = c.detail || c.note || c.description || '';
          let isNightClosed = Boolean(c.isNightClosed);
          // 客戶端即時鐘點保護：即使載入舊日間快照，深夜停駛時段也絕不誤報機捷／高鐵高峰
          if (!isNightClosed && !clientOps.airportMrtOpen) {
            if (hubId === 'a12_a13') {
              isNightClosed = true;
              title = '桃園機場 24H 客運（國光 1819）＆ 計程車區';
              role = '機捷已收班（05:57 首班）';
              level = level === 'high' ? 'medium' : level;
              levelLabel = '🌙 機捷已收班‧客運接駁';
              note = '🌙 桃園機捷已收班（末班 23:35／首班 05:57），深夜紅眼入境旅客全數改搭 24H 國光客運 1819、排班計程車或專車進城。';
            } else if (hubId === 'a1_taipei') {
              isNightClosed = true;
              title = '台北車站（機捷 A1 已收班 ‧ 1819 東三門）';
              role = '機捷停駛中';
              windowTxt = '05:55 首班復駛（預辦 06:00）';
              level = 'low';
              levelLabel = '🌙 機捷＆預辦已收班';
              note = '🌙 機捷 A1（23:35 收班）、北捷與市區預辦登機（21:30 打烊）皆已停止服務，深夜往返機場改至台北車站東三門搭 24H 國光 1819。';
            } else if (hubId === 'a18_thsr') {
              isNightClosed = true;
              role = '高鐵＆機捷皆已收班';
              windowTxt = '06:00 機捷／06:15 高鐵首班';
              level = 'low';
              levelLabel = '🌙 高鐵＆機捷已收班';
              note = '🌙 桃園機捷與台灣高鐵桃園站目前均處夜間收班時段，預計清晨 06:15 首班高鐵發車後恢復南下轉乘。';
            } else if (hubId === 'khh_rmq_gateways' && (!clientOps.khhMrtOpen || clientOps.khhAirportCurfew)) {
              isNightClosed = true;
              role = '深夜宵禁／高捷已收班';
              windowTxt = '05:55 高捷首班／06:30 早班復航';
              level = 'low';
              levelLabel = '🌙 宵禁＆高捷已收班';
            }
          }
          return {
            id: hubId,
            title,
            role,
            window: windowTxt,
            level,
            levelLabel,
            isNightClosed,
            flags: Array.isArray(c.topCountries) && c.topCountries.length > 0
              ? c.topCountries.map((tc) => (typeof tc === 'string' ? tc : `${tc.flag || ''} ${tc.name || ''}${tc.flights ? ` (${tc.flights}班)` : ''}`.trim()))
              : (Array.isArray(c.flags) ? c.flags : (isNightClosed ? [] : defaultFlags)),
            note
          };
        })
      : (!clientOps.airportMrtOpen
        ? [
            {
              id: 'surge-tpe-mrt',
              title: '① 桃園機場 24H 客運（國光 1819）＆ 計程車區',
              role: '機捷已收班（末班 23:35／首班 05:57）',
              window: '深夜紅眼波段',
              level: 'low',
              levelLabel: '🌙 機捷已收班‧客運接駁',
              isNightClosed: true,
              flags: defaultFlags,
              note: '🌙 桃園機場捷運深夜已停駛，紅眼入境旅客全數改搭 24H 國光客運 1819、排班計程車或預約專車進城。'
            },
            {
              id: 'surge-a1-taipei',
              title: '② 台北車站（機捷 A1 已收班 ‧ 1819 東三門）',
              role: '機捷與市區預辦登機皆已收班',
              window: '05:55 首班復駛（預辦 06:00）',
              level: 'low',
              levelLabel: '🌙 機捷＆預辦已收班',
              isNightClosed: true,
              flags: [],
              note: '🌙 機捷 A1 月台與市區預辦登機（21:30 打烊）皆已結束營運，深夜往返機場請至台北車站東三門搭 24H 國光 1819。'
            },
            {
              id: 'surge-a18-hsr',
              title: '③ 高鐵桃園站 A18（高鐵＆機捷已收班）',
              role: '夜間無南下列車',
              window: '06:00 機捷／06:15 高鐵首班',
              level: 'low',
              levelLabel: '🌙 高鐵＆機捷已收班',
              isNightClosed: true,
              flags: [],
              note: '🌙 桃園機捷與台灣高鐵皆已收班，預計清晨 06:15 首班高鐵發車後才恢復中南部轉乘人流。'
            }
          ]
        : [
            {
              id: 'surge-tpe-mrt',
              title: '① 桃園機場 A12／A13 機捷與客運月台',
              role: '入境出關 45–70 分鐘後首波集中月台',
              window: flightsIsLive ? `未來 30–90 分鐘（入境 ${flightSummary.arrivalsCount} 班推算）` : `當前時段 ${currentSlotObj.short} 基準推估`,
              level: (flightSummary.arrivalsCount >= 12 || isPeakInSlot) ? 'high' : 'medium',
              levelLabel: (flightSummary.arrivalsCount >= 12 || isPeakInSlot) ? '出關湧入尖峰' : '穩定進站人流',
              isNightClosed: false,
              flags: defaultFlags,
              note: '下機後約 45–70 分鐘陸續抵達 A12/A13 機捷直達車與 1819 客運乘車處。'
            },
            {
              id: 'surge-a1-taipei',
              title: clientOps.inTownCheckInOpen ? '② 機捷 A1 台北車站（進城首站＋預辦登機）' : '② 機捷 A1 台北車站（夜間進離城‧預辦已打烊）',
              role: clientOps.inTownCheckInOpen ? '入境轉乘北捷往西門/中山 ＋ 出境預辦登機潮' : '預辦登機 21:30 打烊 ‧ 夜間進離城轉乘',
              window: flightsIsLive ? `未來 75–135 分鐘（出境 ${flightSummary.departuresCount} 班併算）` : `當前時段 ${currentSlotObj.short} 雙向交會`,
              level: (flightSummary.arrivalsCount + flightSummary.departuresCount >= 18 || isPeakInSlot) ? 'high' : 'medium',
              levelLabel: '雙向轉乘樞紐高峰',
              isNightClosed: false,
              flags: defaultFlags,
              note: '入境旅客出關搭直達車 35 分後抵北車，多數續轉板南線往西門町或紅線往中山／台北101。'
            },
            {
              id: 'surge-a18-hsr',
              title: '③ 高鐵桃園站 A18（入境轉乘中南部尖峰）',
              role: '星馬港澳與環島客直轉高鐵南下台中／台南／高雄',
              window: flightsIsLive ? '落地後 60–110 分鐘轉乘高鐵窗' : `當前時段 ${currentSlotObj.short} 轉乘流暢`,
              level: (currentSlotId === '12-15' || currentSlotId === '15-18') ? 'medium' : 'low',
              levelLabel: (currentSlotId === '12-15' || currentSlotId === '15-18') ? '中南部轉乘活躍' : '平穩順暢',
              isNightClosed: false,
              flags: ['🇭🇰', '🇸🇬', '🇲🇾', '🇺🇸'],
              note: '機捷往南 18 分鐘即達高鐵桃園站，同時帶動青埔華泰名品城與 Xpark 過境人潮。'
            }
          ]);

    // 3. 北部 16 大車站 + 10 路線
    const rawNorth = src.northernHub || src.northHub || src.northern || {};
    const backendStations = Array.isArray(rawNorth.stations) ? rawNorth.stations : [];
    const backendStationMap = new Map();
    backendStations.forEach((bs) => {
      if (bs && (bs.id || bs.name)) {
        backendStationMap.set(String(bs.id || bs.name), bs);
      }
    });

    const FRONTEND_TO_BACKEND_STATION_ID = {
      'taipei-main': 'st-a1',
      'ximen': 'st-ximen',
      'airport-t1t2': 'st-a12',
      'taipei-101-mrt': 'st-101',
      'zhongshan': 'st-zhongshan',
      'dongmen': 'st-dongmen',
      'songshan': 'st-songshan',
      'ruifang': 'st-ruifang',
      'jiantan': 'st-jiantan',
      'longshan-mrt': 'st-longshan',
      'beimen': 'st-beimen',
      'tamsui-mrt': 'st-tamsui',
      'xinbeitou': 'st-xinbeitou',
      'taoyuan-hsr': 'st-a18'
    };
    const stations = NORTH_STATIONS_CATALOG.map((base) => {
      const mappedBackendId = FRONTEND_TO_BACKEND_STATION_ID[base.id] || '';
      const bs = backendStationMap.get(mappedBackendId) || backendStationMap.get(base.id) || backendStations.find((x) => x && x.name && (x.name.includes(base.shortName) || base.name.includes(x.name))) || null;
      const bySlot = Object.assign({}, base.bySlot);
      if (bs) {
        const rawSlots = bs.bySlot || bs.slotScores || bs.slots || bs.timeSlots;
        if (rawSlots && typeof rawSlots === 'object' && !Array.isArray(rawSlots)) {
          Object.keys(bySlot).forEach((k) => {
            if (Number.isFinite(Number(rawSlots[k]))) bySlot[k] = Number(rawSlots[k]);
          });
        }
      }
      const byCountry = Object.assign({}, base.byCountry);
      if (bs) {
        const rawC = bs.byCountry || bs.countryScores || bs.countryWeights || bs.countries;
        if (rawC && typeof rawC === 'object' && !Array.isArray(rawC)) {
          Object.keys(byCountry).forEach((k) => {
            if (Number.isFinite(Number(rawC[k]))) byCountry[k] = Number(rawC[k]);
          });
        }
      }
      // 依站內即時貼文數給予微幅即時活躍度加成
      let livePostBoost = 0;
      if (spotStatsMap && Array.isArray(base.spotIds)) {
        base.spotIds.forEach((sid) => {
          const st = spotStatsMap.get(sid);
          if (st && st.postCount > 0) livePostBoost += Math.min(8, st.postCount * 2);
        });
      }
      // 依前端即時台灣時間同步判斷該車站軌道系統此刻是否已收班
      const isApMrtSt = base.id === 'airport-t1t2' || (base.systems || []).some((sy) => /機捷/.test(sy));
      const isHsrSt = base.id === 'taoyuan-hsr';
      const isMrtSt = (base.systems || []).some((sy) => /北捷|捷運/.test(sy));
      let isRailOpenNow = true;
      let railStatusLabel = '';
      if (base.id === 'airport-t1t2' && !clientOps.airportMrtOpen) {
        isRailOpenNow = false;
        railStatusLabel = '🌙 機捷已收班（05:57 首班 ‧ 24H 客運接駁中）';
      } else if (isHsrSt && (!clientOps.thsrOpen || !clientOps.airportMrtOpen)) {
        isRailOpenNow = false;
        railStatusLabel = '🌙 高鐵＆機捷已收班（06:15 首班）';
      } else if (isApMrtSt && isMrtSt && !clientOps.airportMrtOpen && !clientOps.taipeiMrtOpen) {
        isRailOpenNow = false;
        railStatusLabel = '🌙 機捷與北捷已收班（05:55 首班 ‧ 1819 客運營運）';
      } else if (isMrtSt && !clientOps.taipeiMrtOpen) {
        isRailOpenNow = false;
        railStatusLabel = '🌙 北捷已收班（06:00 首班）';
      }

      const rawFlightBoost = bs && Number.isFinite(Number(bs.flightBoost ?? bs.liveFlightBoost))
        ? Number(bs.flightBoost ?? bs.liveFlightBoost)
        : ((base.id === 'airport-t1t2' || base.id === 'taipei-main' || base.id === 'taoyuan-hsr') && flightSummary.arrivalsCount >= 6 ? Math.min(12, Math.round(flightSummary.arrivalsCount * 0.6)) : 0);
      const flightBoostNum = isRailOpenNow ? rawFlightBoost : 0;
      if (!isRailOpenNow && bySlot[currentSlotId] !== undefined) {
        bySlot[currentSlotId] = base.id === 'airport-t1t2' ? Math.min(bySlot[currentSlotId], 42) : Math.min(bySlot[currentSlotId], 28);
      }

      const countrySlotScores = (bs && bs.countrySlotScores && typeof bs.countrySlotScores === 'object') ? bs.countrySlotScores : null;
      return {
        ...base,
        bySlot,
        byCountry,
        countrySlotScores,
        isRailOpenNow,
        railStatusLabel,
        typicalReason: (bs && bs.typicalReason) || '',
        livePostBoost,
        flightBoost: flightBoostNum,
        transfers: (bs && Array.isArray(bs.keyRoutes) && bs.keyRoutes.length > 0) ? bs.keyRoutes : ((bs && Array.isArray(bs.transfers) && bs.transfers.length > 0) ? bs.transfers : base.transfers)
      };
    });

    const rawRoutes = Array.isArray(rawNorth.mobilityRoutes) ? rawNorth.mobilityRoutes : (Array.isArray(rawNorth.routes) ? rawNorth.routes : []);
    const mobilityRoutes = rawRoutes.length > 0
      ? rawRoutes.map((r, idx) => ({
          id: r.id || `route_${idx}`,
          title: r.title || r.label || r.name || `${r.from || ''} ⇄ ${r.to || ''}`,
          modes: Array.isArray(r.modes) ? r.modes : (r.mode || r.transport ? [String(r.mode || r.transport)] : ['大眾運輸']),
          duration: String(r.duration || r.durationMin || r.time || '--'),
          fare: String(r.fareTwd || r.fare || r.cost || '依票種計價'),
          peakSlot: Array.isArray(r.peakSlots) ? r.peakSlots.join(' / ') : String(r.peakSlot || r.peak || r.peakHours || '全天熱門'),
          countries: Array.isArray(r.countries)
            ? r.countries
            : (Array.isArray(r.topCountries) ? r.topCountries.map((cc) => countryCodeToMeta(normalizeCountryCodeToFilter(cc)).flag) : ['🇯🇵', '🇰🇷', '🇺🇸']),
          note: String(r.insight || r.note || r.tip || '')
        }))
      : NORTH_MOBILITY_ROUTES_FALLBACK;

    // 4. 搜尋需求 (Google Suggest + Multi-Lang Wiki 7d)
    const rawDemand = src.searchDemand || src.demand || {};
    const rawSuggest = rawDemand.googleSuggest || rawDemand.suggest || null;
    let googleSuggest = GOOGLE_SUGGEST_FALLBACK;
    let suggestIsLive = false;

    if (rawSuggest) {
      const parsedGroups = [];
      const parseItems = (arr, forcedCat) => (Array.isArray(arr) ? arr : []).map((it) => {
        if (typeof it === 'string') return { term: it, zh: '', category: forcedCat || 'general' };
        if (it && typeof it === 'object') {
          return {
            term: String(it.term || it.query || it.q || it.keyword || '').trim(),
            zh: normalizeTaiwanChinese(String(it.zh || it.zhTw || it.translation || it.meaning || '').trim()),
            category: forcedCat || normalizeCategoryCode(it.category || it.topic) || 'general'
          };
        }
        return null;
      }).filter((x) => x && x.term);

      if (Array.isArray(rawSuggest)) {
        rawSuggest.forEach((g) => {
          if (!g) return;
          const cc = normalizeCountryCodeToFilter(g.code || g.countryCode || g.country || g.lang);
          const cm = countryCodeToMeta(cc);
          let items = [];
          if (g.categories && typeof g.categories === 'object') {
            items = [
              ...parseItems(g.categories.travel, 'scenic').slice(0, 3),
              ...parseItems(g.categories.food, 'food').slice(0, 3),
              ...parseItems(g.categories.stay, 'stay').slice(0, 3)
            ];
          } else {
            items = parseItems(g.items || g.queries || g.keywords || g.terms);
          }
          if (items.length > 0) {
            parsedGroups.push({ code: cc, flag: g.flag || cm.flag, label: g.label || `${g.countryName || cm.name}旅客熱搜`, lang: g.lang || cc.toLowerCase(), items });
          }
        });
      } else if (typeof rawSuggest === 'object') {
        Object.entries(rawSuggest).forEach(([k, val]) => {
          const cc = normalizeCountryCodeToFilter(k);
          const cm = countryCodeToMeta(cc);
          const items = Array.isArray(val) ? parseItems(val) : parseItems(val && (val.items || val.queries || val.keywords));
          if (items.length > 0) {
            parsedGroups.push({ code: cc, flag: (val && val.flag) || cm.flag, label: (val && val.label) || `${cm.name}旅客熱搜`, lang: (val && val.lang) || k, items });
          }
        });
      }
      if (parsedGroups.length > 0) {
        googleSuggest = parsedGroups;
        suggestIsLive = true;
      }
    }

    const rawWiki = Array.isArray(rawDemand.wikiTrends) ? rawDemand.wikiTrends
      : (Array.isArray(rawDemand.wikipedia) ? rawDemand.wikipedia : (_clientIntelCache.wikiTrends || []));
    const wikiTrends = rawWiki.map((w, idx) => {
      const byLang = w.byLang || w.langs || {};
      const views7d = Number(w.total7dViews ?? w.views7d ?? w.totalViews ?? w.views ?? 0) || (
        (Number(byLang.ja) || 0) + (Number(byLang.ko) || 0) + (Number(byLang.en) || 0) +
        (Number(byLang.th) || 0) + (Number(byLang.vi) || 0) + (Number(byLang.id) || 0) +
        (Number(byLang.fr) || 0) + (Number(byLang.de) || 0)
      );
      return {
        id: w.id || `wiki_${idx}`,
        name: String(w.name || w.title || w.spotName || '台灣景點'),
        category: String(w.category || '景點'),
        views7d,
        growthPct: Number.isFinite(Number(w.growthPct ?? w.changePct ?? w.deltaPct)) ? Math.round(Number(w.growthPct ?? w.changePct ?? w.deltaPct) * 10) / 10 : 0,
        byLang: {
          ja: Number(byLang.ja || 0),
          ko: Number(byLang.ko || 0),
          en: Number(byLang.en || 0),
          th: Number(byLang.th || 0),
          vi: Number(byLang.vi || 0),
          id: Number(byLang.id || 0),
          fr: Number(byLang.fr || 0),
          de: Number(byLang.de || 0)
        },
        isLive: Boolean(w.isLive !== false && views7d > 0)
      };
    }).filter((w) => w.views7d > 0).sort((a, b) => b.views7d - a.views7d);

    const upcomingHolidays = Array.isArray(rawDemand.upcomingHolidays) ? rawDemand.upcomingHolidays : [];

    // 5. 飲食與住宿 12 大熱區（結合站內即時貼文討論數）
    const safePosts = Array.isArray(posts) ? posts : [];
    const matchZonePostsCount = (z) => {
      let cnt = 0;
      for (let i = 0; i < safePosts.length; i++) {
        const p = safePosts[i];
        if (z.spotId && p.spots.some((s) => s.id === z.spotId)) { cnt++; continue; }
        const hay = `${p.text} ${p.textZh}`.toLowerCase();
        if (Array.isArray(z.keywords) && z.keywords.some((kw) => hay.includes(String(kw).toLowerCase()))) cnt++;
      }
      return cnt;
    };

    const rawFoodZones = Array.isArray(src.foodHotspots) ? src.foodHotspots : (Array.isArray(src.foodZones) ? src.foodZones : []);
    const foodZones = FOOD_ZONES_CATALOG.map((z) => {
      const bz = rawFoodZones.find((x) => x && (x.id === z.id || (x.name && z.name.includes(x.name))));
      return {
        ...z,
        liveMentions: matchZonePostsCount(z) + (bz ? Number(bz.mentions || bz.postCount || 0) : 0)
      };
    });

    const rawStayZones = Array.isArray(src.stayZones) ? src.stayZones : [];
    const stayZones = STAY_ZONES_CATALOG.map((z) => {
      const bz = rawStayZones.find((x) => x && (x.id === z.id || (x.name && z.name.includes(x.name))));
      return {
        ...z,
        liveMentions: matchZonePostsCount(z) + (bz ? Number(bz.mentions || bz.postCount || 0) : 0)
      };
    });

    // 6. 「此刻正在發生什麼」＋「未來 2-6 小時外國人接下來做什麼」雙卡與推演表
    // 若後端快照產出時段與目前台灣時間已跨時段（例如午間快照於深夜開啟），改以目前真實台灣時段即時計算，絕不出現時間錯位
    const backendSlotMatchesNow = !src.activeSlot || src.activeSlot === currentSlotId;
    const rawNN = (backendSlotMatchesNow && src.nowAndNext && typeof src.nowAndNext === 'object') ? src.nowAndNext : {};
    const topStationsNow = stations
      .map((st) => ({ st, score: Math.min(100, (st.bySlot[currentSlotId] || 50) + st.flightBoost + st.livePostBoost) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    const nextSlotId = getTaiwanSlotIdForHour((getTaiwanCurrentHour() + 3) % 24);
    const nextSlotObj = NORTH_TIME_SLOTS.find((s) => s.id === nextSlotId) || NORTH_TIME_SLOTS[4];
    const topStationsNext = stations
      .map((st) => ({ st, score: Math.min(100, (st.bySlot[nextSlotId] || 50) + st.flightBoost) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    const topWikiSurge = wikiTrends.slice().sort((a, b) => b.growthPct - a.growthPct)[0] || null;
    const activeSpotTop = spotStatsMap
      ? Array.from(spotStatsMap.values()).filter((s) => s.postCount > 0).sort((a, b) => b.postCount - a.postCount)[0]
      : null;

    const extractObjBullets = (obj, fallbackArr) => {
      if (obj && typeof obj === 'object') {
        const arr = obj.bullets || obj.highlights || obj.items;
        if (Array.isArray(arr) && arr.length > 0) return arr.map((x) => String(x));
      }
      return fallbackArr;
    };

    const nowObj = rawNN.now || rawNN.current || null;
    const nextObj = rawNN.next || rawNN.next2to6h || rawNN.upcoming || rawNN.forecast || null;
    const happeningArr = Array.isArray(rawNN.happeningNow) ? rawNN.happeningNow : [];
    const nextStepsArr = Array.isArray(rawNN.nextSteps) ? rawNN.nextSteps : [];

    const nowHeadline = (happeningArr[0] && `${happeningArr[0].icon || '⚡'} ${happeningArr[0].title}`)
      || (typeof nowObj === 'string' && nowObj)
      || (nowObj && (nowObj.headline || nowObj.title || nowObj.summary))
      || `${currentSlotObj.label}：北部外國人聚焦 ${topStationsNow.map((x) => x.st.shortName).join('、')}`;

    const nowBullets = happeningArr.length > 0
      ? happeningArr.map((it) => `${it.icon || '▸'} ${it.tag ? `[${it.tag}] ` : ''}${it.title} — ${it.detail || ''}`.trim())
      : extractObjBullets(nowObj, [
          flightsIsLive
            ? `桃園／松山目前追蹤入境 ${flightSummary.arrivalsCount} 班、出境 ${flightSummary.departuresCount} 班（主力客源：${flightSummary.topInboundLabel}）`
            : `目前對應台灣時段「${currentSlotObj.short}」：${currentSlotObj.desc}`,
          taipeiWeather
            ? `台北即時 ${taipeiWeather.icon} ${taipeiWeather.tempC}°C ${taipeiWeather.label}（降雨 ${taipeiWeather.rainProb ?? '--'}%）— ${taipeiWeather.impact}`
            : '正在同步 Open-Meteo 台北即時天氣對室內／室外動線影響...',
          activeSpotTop
            ? `站內外國人即時動態最熱景點為「${activeSpotTop.spot.name}」（${activeSpotTop.postCount} 則討論／${activeSpotTop.photoCount} 張實拍）`
            : '全台 49 處景點與 16 大北部車站外籍動線即時監測中'
        ]);

    const nextHeadline = (nextStepsArr[0] && `${nextStepsArr[0].icon || '🔮'} ${nextStepsArr[0].title}`)
      || (typeof nextObj === 'string' && nextObj)
      || (nextObj && (nextObj.headline || nextObj.title || nextObj.summary))
      || `未來 2–6 小時（${nextSlotObj.short}）外籍人潮將轉移至 ${topStationsNext.map((x) => x.st.shortName).join('、')}`;

    const nextBullets = nextStepsArr.length > 0
      ? nextStepsArr.map((it) => `${it.icon || '▸'} ${it.horizon ? `[${it.horizon}] ` : ''}${it.title} — ${it.detail || ''}`.trim())
      : extractObjBullets(nextObj, [
          !clientOps.airportMrtOpen
            ? `🌙 機捷（23:35 收班）與北捷目前停駛中；剛落地紅眼班機旅客出關後改搭 24H 國光客運 1819、排班計程車或預約專車進城`
            : `剛落地班機旅客將於 45–120 分鐘內陸續湧入「機捷 A12/A13 ➔ 台北車站 A1 ➔ 西門町／中山飯店 Check-in」`,
          taipeiWeather && taipeiWeather.isRainy
            ? `受降雨影響，未來數小時室內景點（台北101 觀景台、故宮、西門商場、地下街與茶屋）將吸納明顯避雨外籍客`
            : `天候穩定下，預計 ${nextSlotObj.short} 時段戶外熱區（${topStationsNext.map((x) => x.st.shortName).join('／')}）與周邊夜市餐飲同步升溫`,
          topWikiSurge && topWikiSurge.growthPct > 0
            ? `多語維基 7 日搜尋飆升領先為「${topWikiSurge.name}」（+${topWikiSurge.growthPct}%），顯示未來數日自由行關注度上揚`
            : `依北部時段節律，建議重點觀察 ${topStationsNext[0]?.st.shortName || '西門站'} 與 ${topStationsNext[1]?.st.shortName || '台北車站'} 周邊食宿動線`
        ]);

    const forecastRows = nextStepsArr.length > 0
      ? nextStepsArr.map((it) => ({
          window: it.horizon || '未來 2–4 小時',
          signal: `${it.icon || '🔮'} ${it.title || '即時動態推演'}`,
          prediction: it.detail || '',
          targets: Array.isArray(it.targetStations) && it.targetStations.length > 0 ? it.targetStations : topStationsNext.map((x) => x.st.shortName)
        }))
      : ((Array.isArray(rawNN.scenarios) && rawNN.scenarios.length > 0)
        ? rawNN.scenarios
        : [
          {
            window: '未來 0.5–2 小時',
            signal: flightsIsLive ? `✈️ 入境 ${flightSummary.arrivalsCount} 班進場（${flightSummary.topInboundLabel}）` : `✈️ 桃園／松山 ${currentSlotObj.short} 國際航班波段`,
            prediction: !clientOps.airportMrtOpen
              ? '🌙 桃園機捷（23:35 收班）與北捷皆已停駛；紅眼班機旅客出關後全數分流至 24H 國光客運 1819、計程車與預約專車抵台北車站東三門與西門／中山飯店。'
              : '下機提領行李後湧入機捷 A12/A13 與國光 1819，陸續於 75 分鐘內抵台北車站 A1 轉板南線往西門／中山辦理入住或寄放行李。',
            targets: !clientOps.airportMrtOpen
              ? ['桃園機場客運／計程車區', '台北車站（1819 東三門）', '西門町 24H 商圈']
              : ['桃園機場 A12/A13', '台北車站 A1', '西門站', '高鐵桃園 A18']
          },
          {
            window: '未來 2–4 小時',
            signal: taipeiWeather ? `${taipeiWeather.icon} 台北 ${taipeiWeather.tempC}°C ${taipeiWeather.label}（降雨 ${taipeiWeather.rainProb ?? '--'}%）` : '🌤️ 台北即時天候與時段轉換',
            prediction: taipeiWeather && taipeiWeather.isRainy
              ? '降雨拉升室內與捷運連通商圈密度，台北101、故宮、永康街茶屋與西門町有棚街區人流明顯增加。'
              : `進入 ${nextSlotObj.label}，瑞芳（九份／十分）、淡水夕陽與信義 101／象山動線加速聚攏。`,
            targets: taipeiWeather && taipeiWeather.isRainy ? ['台北101/世貿', '中山站', '東門站'] : topStationsNext.map((x) => x.st.shortName)
          },
          {
            window: '未來 3–6 小時',
            signal: topWikiSurge ? `📈 多語搜尋動能：${topWikiSurge.name}（7日 ${topWikiSurge.views7d.toLocaleString()} 次）` : '🍜 餐飲與夜間消費節律',
            prediction: '日韓歐美與東南亞旅客集中轉往饒河街、士林、寧夏、西門町與永康街晚餐／夜市消費，隨後分流回西門／中山／信義住宿區。',
            targets: ['松山車站（饒河）', '劍潭站（士林）', '西門站', '東門站（永康街）']
          }
        ]);

    const deepTaiwan = src.deepTaiwan && typeof src.deepTaiwan === 'object'
      ? src.deepTaiwan
      : {
          regionalWeather: [],
          weatherFlowSummary: '正在同步全台北中南東即時氣象...',
          liveFx: { ok: false, items: [] },
          dailyBudgetTwd: [],
          residentDemographics: null,
          expatNeighborhoods: [],
          shoppingTaxRefund: null,
          festivalCalendar: [],
          expatBriefings: [],
          practicalGuide: []
        };

    const favoriteShops = Array.isArray(src.favoriteShops) ? src.favoriteShops : [];
    const hotelShowcase = Array.isArray(src.hotelShowcase) ? src.hotelShowcase : [];
    const otaReviewPulse = src.otaReviewPulse && typeof src.otaReviewPulse === 'object' ? src.otaReviewPulse : null;
    const flightTimeline = (Array.isArray(rawNN.flightTimeline) && rawNN.flightTimeline.length > 0)
      ? rawNN.flightTimeline.map((x) => {
          const dir = x.dir === 'out' ? 'out' : 'in';
          const base = normFlightItem(x, dir);
          return base ? { ...base, dir, remoteName: String(x.remoteName || base.city) } : null;
        }).filter(Boolean)
      : upcomingTimeline;

    return {
      hasBackendIntel: Boolean(rawIntel && Object.keys(rawIntel).length > 0),
      taipeiWeather,
      currentSlotId,
      currentSlotLabel: currentSlotObj.label,
      nowAndNext: { nowHeadline, nowBullets, nextHeadline, nextBullets, forecastRows, flightTimeline },
      northernHub: { stations, mobilityRoutes },
      flights: { summary: flightSummary, airportTransitSurge, byCountry: flightByCountry, arrivals, departures, upcomingTimeline },
      foodZones,
      favoriteShops,
      stayZones,
      hotelShowcase,
      otaReviewPulse,
      searchDemand: { googleSuggest, suggestIsLive, wikiTrends, upcomingHolidays },
      deepTaiwan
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
      this.activeSubView = 'overview'; // 'overview' | 'north' | 'flights' | 'food' | 'stay' | 'demand'
      this.intel = normalizeIntelPayload(null, [], this.spotStatsMap);
      this.rawIntel = null;
      this.regionalForums = FALLBACK_REGIONAL_FORUMS;
      this.googleImporting = false;

      // 北部專區／航班／飲食／住宿／搜尋需求篩選狀態
      this.northSlot = 'now';
      this.northCountry = 'all';
      this.selectedStationId = 'ximen';
      this.flightCountry = 'all';
      this.flightAirport = 'all';
      this.foodRegion = 'all';
      this.foodCountry = 'all';
      this.shopCategory = 'all';
      this.shopQuery = '';
      this.stayRegion = 'all';
      this.stayCountry = 'all';
      this.hotelTier = 'all';
      this.hotelQuery = '';
      this.stayOtaFilter = 'all';
      this._detailHistory = [];
      this._currentDetailEntry = null;
      this.demandCountry = 'all';
      this.demandCategory = 'all';
      this.deepRegion = 'all';
      this.deepGroup = 'all';
      this.deepLifeBoard = 'all';
      this.deepNbSort = 'heat'; // 'heat' | 'order'
      this.deepShopCountry = 'JP';
      this.deepFxTwd = 1000;
      this.deepFxDirection = 'twd_to_foreign'; // 'twd_to_foreign' | 'foreign_to_twd'
      this.deepFxForeignCode = 'JPY';
      this.deepFxForeignAmt = 10000;

      this.filters = {
        region: 'all',
        category: 'all',
        lang: 'all',
        platform: 'all',
        forumCountry: 'all',
        spotId: '',
        neighborhoodId: '',
        onlyPhotos: false,
        onlyWithSpots: false,
        onlyTrackable: false,
        onlyBookmarked: false,
        translationState: 'all', // 'all' | 'untranslated' | 'translated'
        sort: 'latest', // 預設嚴格依最新時間排序
        query: ''
      };
      this.bookmarks = loadBookmarksSet();
      this.activeScenario = '';
      this.mobileFiltersOpen = false;
      this.connectDismissed = false;
      try { this.connectDismissed = localStorage.getItem(STORAGE_KEYS.connectDismissed) === '1'; } catch (_) {}
      this.displayMode = this._loadDisplayMode(); // 'bilingual' | 'zh' | 'orig'
      this.sideTab = 'hotspots'; // 'hotspots' | 'analytics'
      this.visibleLimit = PAGE_SIZE;

      // Leaflet 地圖狀態（預設防捲動黑洞，點擊或解鎖後才開啟拖曳／滾輪縮放）
      this.mainMap = null;
      this.mainTileLayer = null;
      this.hotspotLayer = null;
      this.corridorLayer = null;
      this.showHotspots = true;
      this.showCorridors = true;
      this.mainMapInteractive = false;

      this.northMap = null;
      this.northTileLayer = null;
      this.northOverlayLayer = null;
      this.northMapInteractive = false;
      this._mainMapInFlight = false;
      this._northMapInFlight = false;
      this._intelEnrichInFlight = false;
      this._activeSpotModalToken = 0;
      this._activeAuthorModalToken = 0;
      this._navResizeObserver = null;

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
      this._keydownBound = false;
      this._batchTranslating = false;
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

      let requestedSub = '';
      try {
        const sp = new URLSearchParams(window.location.search || '');
        const rawSub = String(sp.get('sub') || '').trim();
        if (rawSub && SUBVIEW_DEFS.some((s) => s.id === rawSub)) {
          requestedSub = rawSub;
        }
      } catch (_) {}

      if (!this.mounted) {
        this.mounted = true;
        this._renderSkeletonDom(root);
        this._ensureModalsDom();
        this._bindEvents(root);
        this._observeThemeChanges();
        this._initMainMap();
        if (requestedSub && requestedSub !== 'overview') {
          this.switchSubView(requestedSub, { skipScroll: true, skipUrlSync: true });
        }
        this.loadFeed(false);
      } else {
        if (!this._keydownBound) {
          document.addEventListener('keydown', this._boundKeydown);
          this._keydownBound = true;
        }
        if (requestedSub && requestedSub !== this.activeSubView) {
          this.switchSubView(requestedSub, { skipScroll: true, skipUrlSync: true });
        }
        // 再次切回分頁：修復 Leaflet 尺寸並同步狀態
        requestAnimationFrame(() => {
          if (typeof this._syncStickyTop === 'function') this._syncStickyTop();
          if (this.mainMap) {
            try { this.mainMap.invalidateSize(true); } catch (_) {}
          }
          if (this.northMap && this.activeSubView === 'north') {
            try { this.northMap.invalidateSize(true); } catch (_) {}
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
      if (this._keydownBound) {
        document.removeEventListener('keydown', this._boundKeydown);
        this._keydownBound = false;
      }
      if (this._searchDebounce) { clearTimeout(this._searchDebounce); this._searchDebounce = null; }
      if (this._shopSearchDebounce) { clearTimeout(this._shopSearchDebounce); this._shopSearchDebounce = null; }
      if (this._hotelSearchDebounce) { clearTimeout(this._hotelSearchDebounce); this._hotelSearchDebounce = null; }
      // 離開外國人分頁時自動關閉所有殘留彈窗並解除 body 捲動鎖定
      while (this.closeActiveModal()) {}
      document.body.classList.remove('fp-modal-open');
      const fab = document.getElementById('fpFabGroup');
      if (fab) fab.hidden = true;
    }

    // 供 Android 返回鍵依序消費：關彈窗 ➔ 非總覽子分頁回總覽 ➔ 收合手機篩選抽屜
    handleBackNavigation() {
      if (this.closeActiveModal()) return true;
      if (this.active && this.activeSubView !== 'overview') {
        this.switchSubView('overview');
        return true;
      }
      if (this.active && this.mobileFiltersOpen) {
        this.mobileFiltersOpen = false;
        const panel = document.getElementById('fpFilterPanel');
        if (panel) panel.classList.remove('is-mobile-open');
        this._renderFilterBars();
        return true;
      }
      return false;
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
      // 深淺地圖皆採同一套 OpenStreetMap 圖磚並由 CSS filter 即時切換深淺色，無須重載圖磚造成閃爍
      if (this._themeObserver || typeof MutationObserver === 'undefined') return;
      this._themeObserver = new MutationObserver(() => {
        if (this.mainMap) { try { this.mainMap.invalidateSize(false); } catch (_) {} }
        if (this.northMap) { try { this.northMap.invalidateSize(false); } catch (_) {} }
        if (this.authorMap) { try { this.authorMap.invalidateSize(false); } catch (_) {} }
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
            <button type="button" class="fp-kpi-card is-interactive fp-focusable" tabindex="0" data-fp-action="kpi-click" data-kpi="posts" title="點擊直達最新外國旅人動態牆">
              <div class="fp-kpi-label"><span>📡 即時外國旅人動態</span><span class="fp-kpi-subtag">LIVE</span></div>
              <div class="fp-kpi-val is-cyan" id="fpKpiPosts">--</div>
              <div class="fp-kpi-meta" id="fpKpiPostsSub">多來源即時聚合中</div>
            </button>
            <button type="button" class="fp-kpi-card is-interactive fp-focusable" tabindex="0" data-fp-action="kpi-click" data-kpi="top-spot" title="點擊檢視最夯第 1 名台灣景點詳情">
              <div class="fp-kpi-label"><span>📍 偵測活躍台灣景點</span><span class="fp-kpi-subtag">49 景點庫</span></div>
              <div class="fp-kpi-val is-warm" id="fpKpiSpots">--</div>
              <div class="fp-kpi-meta" id="fpKpiTopSpot">最夯景點計算中</div>
            </button>
            <button type="button" class="fp-kpi-card is-interactive fp-focusable" tabindex="0" data-fp-action="kpi-click" data-kpi="top-lang" title="點擊篩選最高聲量客源語系">
              <div class="fp-kpi-label"><span>🌏 最高聲量客源語系</span><span class="fp-kpi-subtag">社群佔比</span></div>
              <div class="fp-kpi-val is-green" id="fpKpiLang">--</div>
              <div class="fp-kpi-meta" id="fpKpiLangSub">即時語系分析中</div>
            </button>
            <button type="button" class="fp-kpi-card is-interactive fp-focusable" tabindex="0" data-fp-action="kpi-click" data-kpi="trackable" title="點擊僅看可追蹤世界動向作者">
              <div class="fp-kpi-label"><span>🌍 可追蹤世界動向作者</span><span class="fp-kpi-subtag">航跡透視</span></div>
              <div class="fp-kpi-val is-violet" id="fpKpiTrackable">--</div>
              <div class="fp-kpi-meta">支援來台前 ➔ 台灣 ➔ 離台後航線</div>
            </button>
          </div>

          <div class="fp-search-row">
            <div class="fp-search-box">
              <span class="fp-search-icon" aria-hidden="true">🔍</span>
              <input type="search" id="fpSearchInput" class="fp-search-input fp-focusable" tabindex="0"
                placeholder="搜尋台灣景點、美食、住宿、車站、外文原文或繁中譯文（例如：九份、小籠包、西門町、機捷、Jiufen）..."
                aria-label="搜尋台灣旅人動態" />
              <button type="button" id="fpSearchClear" class="fp-search-clear fp-focusable" tabindex="0" data-fp-action="clear-search" aria-label="清除搜尋" hidden>&times;</button>
            </div>
          </div>
        </header>

        <!-- 六大子分頁指揮列 -->
        <nav class="fp-subnav-wrap" aria-label="台灣外籍旅遊全維度子分頁">
          <div class="fp-subnav-bar" id="fpSubNavBar" role="tablist">
            ${SUBVIEW_DEFS.map((sv) => `
              <button type="button" role="tab" id="fpSubNav_${sv.id}" class="fp-subnav-btn fp-focusable ${this.activeSubView === sv.id ? 'active' : ''}"
                tabindex="0" aria-selected="${this.activeSubView === sv.id ? 'true' : 'false'}"
                data-fp-action="switch-subview" data-view="${sv.id}">
                <span>${sv.icon} ${escapeHtml(sv.label)}</span>
                <span class="fp-subnav-badge" id="fpSubBadge_${sv.id}">--</span>
              </button>
            `).join('')}
          </div>
        </nav>

        <!-- ==================== 子分頁 1：即時總覽 & 全台熱點 ==================== -->
        <div class="fp-subview" id="fpSubView_overview">
          <!-- 一鍵情境探索捷徑列（零學習門檻，1 秒直達最想看的情報） -->
          <section class="fp-scenario-bar" id="fpScenarioBar" aria-label="一鍵情境探索捷徑"></section>

          <section class="fp-nownext-grid" id="fpNowNextGrid" aria-label="此刻發生與未來動向預測"></section>
          <section class="fp-connect-bar" id="fpConnectBar" aria-label="Google 地圖與主流社群串接導覽"></section>

          <section class="fp-filter-panel ${this.mobileFiltersOpen ? 'is-mobile-open' : ''}" id="fpFilterPanel" aria-label="多維度動態篩選器">
            <div class="fp-mobile-filter-bar" id="fpMobileFilterBar"></div>
            <div class="fp-filter-rows-body" id="fpFilterRowsBody">
              <div class="fp-filter-row">
                <span class="fp-filter-row-label">🧭 旅遊主題</span>
                <div class="fp-pill-strip" id="fpCategoryPills"></div>
              </div>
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
            </div>
          </section>

          <section class="fp-stage-grid" aria-label="全台即時熱點地圖與人流分析">
            <div class="fp-panel">
              <div class="fp-panel-header">
                <div>
                  <div class="fp-panel-title">🗺️ 全台國際旅人熱點與跨縣市移動走廊</div>
                  <div class="fp-panel-sub">點擊任一圓點即開啟景點深度資訊、4K 實況鏡頭、Wikimedia 實拍與 Google／IG／Threads 打卡評論</div>
                </div>
              </div>
              <div class="fp-map-wrapper">
                <div id="fpTaiwanMap" class="fp-leaflet-map" aria-label="台灣即時旅人熱點地圖"></div>
                <div class="fp-map-toolbar">
                  <button type="button" id="fpBtnToggleHotspots" class="fp-map-tool-btn active fp-focusable" tabindex="0" data-fp-action="toggle-hotspots">📍 景點熱點</button>
                  <button type="button" id="fpBtnToggleCorridors" class="fp-map-tool-btn active fp-focusable" tabindex="0" data-fp-action="toggle-corridors">🔀 旅人移動走廊</button>
                  <button type="button" id="fpBtnToggleMapDrag" class="fp-map-tool-btn fp-map-drag-btn fp-focusable" tabindex="0" data-fp-action="toggle-main-map-drag">🔒 拖曳地圖</button>
                  <button type="button" id="fpBtnResetMap" class="fp-map-tool-btn fp-focusable" tabindex="0" data-fp-action="reset-map">🔄 重設視角</button>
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

          <section class="fp-forum-strip-panel" id="fpRegionalForumsBar" aria-label="各國當地熱門旅遊論壇快門列"></section>

          <section aria-label="全社群即時打卡動態牆" id="fpFeedSection">
            <div class="fp-feed-section-head">
              <div class="fp-feed-title-group">
                <div class="fp-feed-title">
                  <span>📸 純旅遊即時台灣旅人動態牆（預設最新排序）</span>
                  <span class="fp-feed-count-badge" id="fpFeedCountBadge">0 則</span>
                </div>
                <div class="fp-panel-sub" id="fpFeedHintText">已自動濾除政治／選舉／機器人雜訊；點擊「🌍 追蹤世界動向」可透視外國旅人全球航跡</div>
              </div>
              <div class="fp-feed-head-actions">
                <button type="button" id="fpBtnBatchTranslate" class="fp-btn fp-btn-sm fp-btn-batch-translate fp-focusable" tabindex="0"
                  data-fp-action="batch-translate-visible" title="將目前畫面上尚未翻譯的外語貼文一次批次翻成繁體中文（台灣）">
                  ⚡ 一鍵批次翻譯可視外語
                </button>
                <button type="button" id="fpBtnExportBookmarks" class="fp-btn fp-btn-sm fp-btn-export-md fp-focusable" tabindex="0"
                  data-fp-action="export-bookmarks-md" title="將已收藏貼文（或目前篩選前 8 則）彙整為 Markdown 旅遊行程清單">
                  📋 匯出口袋行程 (MD)
                </button>
              </div>
            </div>
            <div class="fp-active-filter-bar" id="fpActiveFilterBar" hidden></div>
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
        </div>

        <!-- ==================== 子分頁 2：北部地區全維度專區 ==================== -->
        <div class="fp-subview" id="fpSubView_north" hidden></div>

        <!-- ==================== 子分頁 3：即時航班出入境與機場車站推算 ==================== -->
        <div class="fp-subview" id="fpSubView_flights" hidden></div>

        <!-- ==================== 子分頁 4：在台飲食即時情報 ==================== -->
        <div class="fp-subview" id="fpSubView_food" hidden></div>

        <!-- ==================== 子分頁 5：在台住宿即時情報 ==================== -->
        <div class="fp-subview" id="fpSubView_stay" hidden></div>

        <!-- ==================== 子分頁 6：網路搜尋需求與動向預測 ==================== -->
        <div class="fp-subview" id="fpSubView_demand" hidden></div>

        <!-- ==================== 子分頁 7：在台外國人深度情報（生活聚落 × 居留結構 × 退稅伴手禮 × 匯率氣象 × 活動） ==================== -->
        <div class="fp-subview" id="fpSubView_deep" hidden></div>

        <!-- 右下角單手懸浮快速操作列（回頂部＋開篩選） -->
        <div class="fp-fab-group" id="fpFabGroup" hidden>
          <button type="button" class="fp-fab-btn is-filter fp-focusable" tabindex="0" data-fp-action="jump-filter-drawer" aria-label="開啟篩選器" title="開啟快速篩選">🎛️</button>
          <button type="button" class="fp-fab-btn fp-focusable" tabindex="0" data-fp-action="scroll-top" aria-label="回到頂部" title="回到頂部">⬆️</button>
        </div>
      `;

      this._renderScenarioBar();
      this._renderOverviewTopCards();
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
        },
        {
          id: 'fpDetailModal',
          cls: '',
          title: '🔎 旅人深度情報解析',
          subtitle: '完整雙語原文、優缺點實評、六大訂房網與即時關聯動態'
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

    _syncBodyModalLock() {
      const anyOpen = ['fpSpotModal', 'fpAuthorModal', 'fpPhotoModal', 'fpByokModal', 'fpDetailModal']
        .some((id) => document.getElementById(id)?.classList.contains('active'));
      document.body.classList.toggle('fp-modal-open', anyOpen);
    }

    _openModal(modalId) {
      const el = document.getElementById(modalId);
      if (!el) return;
      if (!el.classList.contains('active')) {
        this._lastModalTriggers.set(modalId, document.activeElement);
      }
      el.classList.add('active');
      el.setAttribute('aria-hidden', 'false');
      this._syncBodyModalLock();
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
      if (modalId === 'fpDetailModal') {
        this._detailHistory = [];
        this._currentDetailEntry = null;
      }
      this._syncBodyModalLock();
      const trigger = this._lastModalTriggers.get(modalId);
      this._lastModalTriggers.delete(modalId);
      if (trigger && typeof trigger.focus === 'function' && document.contains(trigger)) {
        try { trigger.focus(); } catch (_) {}
      }
      return true;
    }

    // 供 Escape 鍵與 Android MainActivity.kt 返回鍵依序呼叫
    closeActiveModal() {
      const order = ['fpPhotoModal', 'fpByokModal', 'fpDetailModal', 'fpAuthorModal', 'fpSpotModal'];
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
      if (!this._keydownBound) {
        document.addEventListener('keydown', this._boundKeydown);
        this._keydownBound = true;
      }

      const searchInput = document.getElementById('fpSearchInput');
      if (searchInput) {
        const applySearch = () => {
          const val = searchInput.value;
          const clr = document.getElementById('fpSearchClear');
          if (clr) clr.hidden = !val;
          this.filters.query = val.trim();
          this.activeScenario = '';
          this.visibleLimit = PAGE_SIZE;
          if (this.filters.query && this.activeSubView !== 'overview') {
            this.switchSubView('overview', { skipScroll: true });
          }
          this._renderScenarioBar();
          this._renderFilterBars();
          this._renderFeed();
        };
        let fpComposing = false;
        searchInput.addEventListener('compositionstart', () => { fpComposing = true; });
        searchInput.addEventListener('compositionend', () => {
          fpComposing = false;
          clearTimeout(this._searchDebounce);
          applySearch();
        });
        searchInput.addEventListener('input', () => {
          const clr = document.getElementById('fpSearchClear');
          if (clr) clr.hidden = !searchInput.value;
          if (fpComposing) return;
          clearTimeout(this._searchDebounce);
          this._searchDebounce = setTimeout(applySearch, 180);
        });
        searchInput.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') {
            clearTimeout(this._searchDebounce);
            applySearch();
            const fg = document.getElementById('fpFeedSection') || document.getElementById('fpFeedGrid');
            if (fg) fg.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
        });
      }

      // 匯率雙向試算器與名店/飯店搜尋輸入事件委派（局部更新＋防抖，絕不卡頓或遺失焦點）
      root.addEventListener('input', (ev) => {
        const t = ev.target;
        if (!t) return;
        if (t.id === 'fpFxCustomInput') {
          const raw = Number(t.value);
          if (Number.isFinite(raw) && raw >= 0 && raw <= 99999999) {
            this.deepFxTwd = raw;
            this._updateDeepFxValuesInPlace();
          }
        } else if (t.id === 'fpFxForeignInput') {
          const raw = Number(t.value);
          if (Number.isFinite(raw) && raw >= 0 && raw <= 999999999) {
            this.deepFxForeignAmt = raw;
            this._updateDeepFxValuesInPlace();
          }
        } else if (t.id === 'fpShopSearchInput') {
          this.shopQuery = String(t.value || '');
          clearTimeout(this._shopSearchDebounce);
          this._shopSearchDebounce = setTimeout(() => this._updateFavoriteShopsInPlace(), 160);
        } else if (t.id === 'fpHotelSearchInput') {
          this.hotelQuery = String(t.value || '');
          clearTimeout(this._hotelSearchDebounce);
          this._hotelSearchDebounce = setTimeout(() => this._updateHotelShowcaseInPlace(), 160);
        }
      });
      root.addEventListener('change', (ev) => {
        const t = ev.target;
        if (!t) return;
        if (t.id === 'fpFxForeignSelect') {
          this.deepFxForeignCode = String(t.value || 'JPY');
          this._updateDeepFxValuesInPlace();
        }
      });

      // 動態對齊 Sticky 子分頁列與主導覽列高度（使用 ResizeObserver 杜絕 1024px 換行遮擋）
      const syncStickyTop = () => {
        const topNav = document.querySelector('.top-nav');
        const rootEl = document.getElementById('foreignPulseSection');
        if (topNav && rootEl) {
          const h = Math.ceil(topNav.getBoundingClientRect().height || 54);
          rootEl.style.setProperty('--fp-sticky-top', `${Math.max(44, h)}px`);
        }
      };
      this._syncStickyTop = syncStickyTop;
      syncStickyTop();
      requestAnimationFrame(syncStickyTop);
      if (typeof ResizeObserver !== 'undefined' && !this._navResizeObserver) {
        const topNav = document.querySelector('.top-nav');
        if (topNav) {
          this._navResizeObserver = new ResizeObserver(syncStickyTop);
          this._navResizeObserver.observe(topNav);
        }
      }
      if (!this._boundResizeSticky) {
        this._boundResizeSticky = syncStickyTop;
        window.addEventListener('resize', this._boundResizeSticky, { passive: true });
      }

      // 懸浮回頂部／快速篩選 FAB 顯隱控制
      if (!this._boundScroll) {
        this._boundScroll = () => {
          const fab = document.getElementById('fpFabGroup');
          if (!fab) return;
          const visible = this.active && (window.scrollY || document.documentElement.scrollTop || 0) > 480;
          fab.hidden = !visible;
        };
        window.addEventListener('scroll', this._boundScroll, { passive: true });
      }

      // 照片燈箱手機觸控左右滑動手勢切換
      const photoModal = document.getElementById('fpPhotoModal');
      if (photoModal && !photoModal.dataset.swipeBound) {
        photoModal.dataset.swipeBound = '1';
        let touchStartX = 0;
        let touchStartY = 0;
        photoModal.addEventListener('touchstart', (e) => {
          if (e.touches && e.touches.length === 1) {
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
          }
        }, { passive: true });
        photoModal.addEventListener('touchend', (e) => {
          if (!e.changedTouches || e.changedTouches.length === 0) return;
          const dx = e.changedTouches[0].clientX - touchStartX;
          const dy = e.changedTouches[0].clientY - touchStartY;
          if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.35) {
            this._stepPhotoModal(dx < 0 ? 1 : -1);
          }
        }, { passive: true });
      }
    }

    _onGlobalKeydown(e) {
      // 獨立支援 Escape 逐層關閉站內彈窗，並阻斷外層頁面重複呼叫導致一次關掉兩層彈窗！
      if (e.key === 'Escape' && this.closeActiveModal()) {
        e.preventDefault();
        if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
        e.stopPropagation();
        return;
      }
      // 照片燈箱左右鍵切換
      const photoModal = document.getElementById('fpPhotoModal');
      if (photoModal && photoModal.classList.contains('active')) {
        if (e.key === 'ArrowLeft') { e.preventDefault(); this._stepPhotoModal(-1); return; }
        if (e.key === 'ArrowRight') { e.preventDefault(); this._stepPhotoModal(1); return; }
      }

      // TV D-Pad / 鍵盤無障礙：在非原生 button/a/input 上按 Enter 或 Space 觸發 click
      if ((e.key === 'Enter' || e.key === ' ') && document.activeElement) {
        const el = document.activeElement;
        const isInteractive = el.classList?.contains('fp-focusable') || el.getAttribute?.('role') === 'button' || el.hasAttribute?.('data-fp-action');
        if (isInteractive) {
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
      const closeBtn = e.target.closest('[data-fp-close-modal], .fp-modal-close');
      if (closeBtn) {
        const targetModalId = closeBtn.getAttribute('data-fp-close-modal') || (e.currentTarget && e.currentTarget.id) || '';
        if (targetModalId) this._closeModal(targetModalId);
        return;
      }
      // 放行標準外部超連結，避免外層卡片的 data-fp-action 搶先攔截
      const anchorEl = e.target.closest('a[href]');
      if (anchorEl && !anchorEl.hasAttribute('data-fp-action')) {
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
        case 'switch-subview': {
          const v = el.getAttribute('data-view');
          if (v) this.switchSubView(v);
          break;
        }
        case 'import-google-reviews':
          triggerHapticFeedback();
          this._importGoogleReviewsToFeed();
          break;
        case 'filter-category':
          this.filters.category = el.getAttribute('data-val') || 'all';
          this.visibleLimit = PAGE_SIZE;
          this._renderFilterBars();
          this._renderFeed();
          break;
        case 'north-slot':
          this.northSlot = el.getAttribute('data-val') || 'now';
          this._renderNorthView();
          break;
        case 'north-country':
          this.northCountry = el.getAttribute('data-val') || 'all';
          this._renderNorthView();
          break;
        case 'select-station': {
          const sid = el.getAttribute('data-station-id');
          if (sid) {
            this.selectedStationId = sid;
            this._renderNorthView();
            const st = this.intel.northernHub.stations.find((x) => x.id === sid);
            if (st && this.northMap) {
              try { this.northMap.flyTo([st.lat, st.lon], 13, { duration: 0.55 }); } catch (_) {}
            }
            const drawer = document.getElementById('fpNorthStationDrawer');
            if (drawer) {
              drawer.classList.remove('is-flash');
              void drawer.offsetWidth;
              drawer.classList.add('is-flash');
              if (window.innerWidth <= 1160) {
                setTimeout(() => drawer.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
              }
            }
          }
          break;
        }
        case 'jump-north-station': {
          const rawTarget = String(el.getAttribute('data-station-hint') || '').trim();
          const stations = (this.intel && this.intel.northernHub && this.intel.northernHub.stations) || [];
          let hit = null;
          if (/桃園機場|A12|A13|客運／計程車|T1\/T2/.test(rawTarget)) {
            hit = stations.find((s) => s.id === 'airport-t1t2');
          } else if (/台北車站|北車|A1|1819/.test(rawTarget)) {
            hit = stations.find((s) => s.id === 'taipei-main');
          } else if (/西門/.test(rawTarget)) {
            hit = stations.find((s) => s.id === 'ximen');
          } else if (/高鐵桃園|A18|青埔/.test(rawTarget)) {
            hit = stations.find((s) => s.id === 'taoyuan-hsr');
          }
          if (!hit) {
            hit = stations.find((s) =>
              rawTarget.includes(s.shortName) || s.shortName.includes(rawTarget) ||
              rawTarget.includes(s.name) || (s.keywords || []).some((k) => rawTarget.toLowerCase().includes(String(k).toLowerCase()))
            );
          }
          if (hit) this.selectedStationId = hit.id;
          this.switchSubView('north');
          setTimeout(() => {
            const drawer = document.getElementById('fpNorthStationDrawer');
            if (drawer) {
              drawer.classList.add('is-flash');
              drawer.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
          }, 160);
          break;
        }
        case 'north-reset-map':
          if (this.northMap) {
            try { this.northMap.flyTo([25.065, 121.48], 11, { duration: 0.65 }); } catch (_) {}
          }
          break;
        case 'toggle-main-map-drag':
          this._toggleMapInteraction('main');
          break;
        case 'toggle-north-map-drag':
          this._toggleMapInteraction('north');
          break;
        case 'north-jump-feed': {
          const cat = el.getAttribute('data-cat') || 'all';
          this.filters.region = 'north';
          this.filters.category = cat;
          this.activeScenario = '';
          this.visibleLimit = PAGE_SIZE;
          this.switchSubView('overview');
          this._renderScenarioBar();
          this._renderFilterBars();
          this._renderMapOverlays();
          this._renderSidePanel();
          this._renderFeed();
          setTimeout(() => {
            const fg = document.getElementById('fpFeedSection') || document.getElementById('fpFeedGrid');
            if (fg) fg.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 100);
          break;
        }
        case 'flight-country':
          this.flightCountry = el.getAttribute('data-val') || 'all';
          this._renderFlightsView();
          break;
        case 'flight-airport':
          this.flightAirport = el.getAttribute('data-val') || 'all';
          this._renderFlightsView();
          break;
        case 'flight-jump-north': {
          const fc = this.flightCountry;
          const mapNorth = { JP: 'JP', KR: 'KR', HK: 'HK', US: 'US', TH: 'TH', VN: 'VN', SG: 'SGMY', MY: 'SGMY', PH: 'SGMY', ID: 'SGMY' };
          this.northCountry = mapNorth[fc] || 'all';
          this.northSlot = 'now';
          this.switchSubView('north');
          if (fc === 'PH' || fc === 'ID') {
            this._showToast('已切至北部 16 站「東南亞／新馬英語圈」綜合客源檢視');
          }
          break;
        }
        case 'flight-jump-posts': {
          const fc = this.flightCountry;
          const mapLang = { JP: 'ja', KR: 'ko', HK: 'zh', US: 'en', TH: 'th', VN: 'vi', SG: 'en', MY: 'en', PH: 'en', ID: 'id' };
          this.filters.lang = mapLang[fc] || 'all';
          this.filters.platform = 'all';
          this.filters.forumCountry = 'all';
          this.filters.region = 'all';
          this.filters.category = 'all';
          this.filters.spotId = '';
          this.filters.query = '';
          this.filters.neighborhoodId = '';
          this.filters.onlyWithSpots = false;
          this.filters.onlyTrackable = false;
          const inp = document.getElementById('fpSearchInput');
          if (inp) inp.value = '';
          const clr = document.getElementById('fpSearchClear');
          if (clr) clr.hidden = true;
          this.activeScenario = '';
          this.visibleLimit = PAGE_SIZE;
          this.switchSubView('overview');
          this._renderScenarioBar();
          this._renderFilterBars();
          this._renderMapOverlays();
          this._renderSidePanel();
          this._renderFeed();
          setTimeout(() => {
            const fg = document.getElementById('fpFeedSection') || document.getElementById('fpFeedGrid');
            if (fg) fg.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 100);
          break;
        }
        case 'food-region':
          this.foodRegion = el.getAttribute('data-val') || 'all';
          this._renderFoodView();
          break;
        case 'food-country':
          this.foodCountry = el.getAttribute('data-val') || 'all';
          this._renderFoodView();
          break;
        case 'shop-category':
          this.shopCategory = el.getAttribute('data-val') || 'all';
          this._renderFoodView();
          break;
        case 'shop-clear-search': {
          this.shopQuery = '';
          const sinp = document.getElementById('fpShopSearchInput');
          if (sinp) sinp.value = '';
          this._updateFavoriteShopsInPlace();
          break;
        }
        case 'shop-jump-posts': {
          const kw = String(el.getAttribute('data-kw') || '').trim();
          this._closeModal('fpDetailModal');
          this.filters.query = kw;
          this.filters.spotId = '';
          this.filters.region = 'all';
          this.filters.lang = 'all';
          this.filters.category = 'all';
          this.filters.platform = 'all';
          this.filters.forumCountry = 'all';
          this.filters.neighborhoodId = '';
          this.filters.onlyWithSpots = false;
          this.filters.onlyTrackable = false;
          this.activeScenario = '';
          this.visibleLimit = PAGE_SIZE;
          const inp = document.getElementById('fpSearchInput');
          if (inp) inp.value = kw;
          const clr = document.getElementById('fpSearchClear');
          if (clr) clr.hidden = !kw;
          this.switchSubView('overview');
          this._renderScenarioBar();
          this._renderFilterBars();
          this._renderMapOverlays();
          this._renderSidePanel();
          this._renderFeed();
          setTimeout(() => {
            const feedEl = document.getElementById('fpFeedSection') || document.getElementById('fpFeedGrid');
            if (feedEl) feedEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 100);
          break;
        }
        case 'jump-favorite-shops': {
          this._closeModal('fpDetailModal');
          this.switchSubView('food');
          setTimeout(() => {
            const sec = document.getElementById('fpFavShopsSection');
            if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 80);
          break;
        }
        case 'jump-hotel-showcase': {
          this._closeModal('fpDetailModal');
          this.switchSubView('stay');
          setTimeout(() => {
            const sec = document.getElementById('fpHotelShowcaseSection');
            if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 80);
          break;
        }
        case 'stay-region':
          this.stayRegion = el.getAttribute('data-val') || 'all';
          this._renderStayView();
          break;
        case 'stay-country':
          this.stayCountry = el.getAttribute('data-val') || 'all';
          this._renderStayView();
          break;
        case 'hotel-tier':
          this.hotelTier = el.getAttribute('data-val') || 'all';
          this._renderStayView();
          break;
        case 'hotel-clear-search': {
          this.hotelQuery = '';
          const hinp = document.getElementById('fpHotelSearchInput');
          if (hinp) hinp.value = '';
          this._updateHotelShowcaseInPlace();
          break;
        }
        case 'stay-ota-filter': {
          const val = el.getAttribute('data-val') || 'all';
          this.stayOtaFilter = this.stayOtaFilter === val ? 'all' : val;
          this._renderStayView();
          setTimeout(() => {
            const feedSec = document.getElementById('fpStayReviewsSection');
            if (feedSec) feedSec.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 80);
          break;
        }
        case 'open-post-detail': {
          const pid = el.getAttribute('data-post-id');
          if (pid) this.openPostDetailModal(pid);
          break;
        }
        case 'open-hotel-detail': {
          const hid = el.getAttribute('data-hotel-id');
          if (hid) this.openHotelDetailModal(hid);
          break;
        }
        case 'open-stay-zone-detail': {
          const zid = el.getAttribute('data-zone-id');
          if (zid) this.openStayZoneDetailModal(zid);
          break;
        }
        case 'open-shop-detail': {
          const sid = el.getAttribute('data-shop-id');
          if (sid) this.openShopDetailModal(sid);
          break;
        }
        case 'open-flight-detail': {
          const fno = el.getAttribute('data-flight-no') || '';
          const fdir = el.getAttribute('data-flight-dir') || 'in';
          const twAp = el.getAttribute('data-tw-airport') || '';
          const schedT = el.getAttribute('data-sched-time') || '';
          if (fno) this.openFlightDetailModal(fno, fdir, twAp, schedT);
          break;
        }
        case 'open-forum-detail': {
          const cc = el.getAttribute('data-cc') || 'OTA_STAY';
          this.openForumDetailModal(cc);
          break;
        }
        case 'detail-back': {
          this._popDetailHistory();
          break;
        }
        case 'reset-stay-filters': {
          this.stayRegion = 'all';
          this.stayCountry = 'all';
          this.stayOtaFilter = 'all';
          this.hotelTier = 'all';
          this.hotelQuery = '';
          this._renderStayView();
          break;
        }
        case 'demand-country':
          this.demandCountry = el.getAttribute('data-val') || 'all';
          this._renderDemandView();
          break;
        case 'demand-category':
          this.demandCategory = el.getAttribute('data-val') || 'all';
          this._renderDemandView();
          break;
        case 'deep-region':
          this.deepRegion = el.getAttribute('data-val') || 'all';
          this._renderDeepTaiwanView();
          break;
        case 'deep-group':
          this.deepGroup = el.getAttribute('data-val') || 'all';
          this._renderDeepTaiwanView();
          break;
        case 'deep-nb-sort':
          this.deepNbSort = el.getAttribute('data-val') === 'order' ? 'order' : 'heat';
          this._renderDeepTaiwanView();
          break;
        case 'deep-life-board':
          this.deepLifeBoard = el.getAttribute('data-val') || 'all';
          this._renderDeepTaiwanView();
          break;
        case 'deep-weather-filter': {
          const rawRid = el.getAttribute('data-region') || 'all';
          const rid = rawRid === 'kenting' ? 'east' : (rawRid === 'islands' ? 'all' : rawRid);
          this.deepRegion = this.deepRegion === rid ? 'all' : rid;
          this._renderDeepTaiwanView();
          const nbSec = document.getElementById('fpDeepSec_neighborhoods');
          if (nbSec) nbSec.scrollIntoView({ behavior: 'smooth', block: 'start' });
          break;
        }
        case 'deep-shop-country':
          this.deepShopCountry = el.getAttribute('data-val') || 'JP';
          this._renderDeepTaiwanView();
          break;
        case 'deep-fx-direction': {
          const dir = el.getAttribute('data-val') === 'foreign_to_twd' ? 'foreign_to_twd' : 'twd_to_foreign';
          this.deepFxDirection = dir;
          this._renderDeepTaiwanView();
          break;
        }
        case 'deep-fx-amount': {
          const amt = Number(el.getAttribute('data-val')) || 1000;
          this.deepFxDirection = 'twd_to_foreign';
          this.deepFxTwd = amt;
          const inp = document.getElementById('fpFxCustomInput');
          if (inp) {
            inp.value = String(amt);
            this._updateDeepFxValuesInPlace();
          } else {
            this._renderDeepTaiwanView();
          }
          break;
        }
        case 'deep-anchor-jump': {
          const targetId = el.getAttribute('data-target') || '';
          const sec = targetId ? document.getElementById(targetId) : null;
          if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
          break;
        }
        case 'copy-hotline': {
          const phone = String(el.getAttribute('data-phone') || '').trim();
          const label = String(el.getAttribute('data-label') || phone);
          if (phone) this._copyPlainText(phone, `已複製電話號碼「${phone}」（${label}）`);
          break;
        }
        case 'deep-nb-search': {
          const nbId = String(el.getAttribute('data-nb-id') || '').trim();
          const kw = String(el.getAttribute('data-kw') || '').trim();
          if (nbId) {
            this._filterByNeighborhoodId(nbId);
          } else if (kw) {
            this._smartJumpFromSearchTerm(kw, kw, '');
          }
          break;
        }
        case 'search-term-jump': {
          const rawTerm = String(el.getAttribute('data-term') || '').trim();
          const zhTerm = String(el.getAttribute('data-zh') || '').trim();
          const catHint = String(el.getAttribute('data-cat') || '').trim();
          if (rawTerm || zhTerm) {
            this._smartJumpFromSearchTerm(rawTerm, zhTerm, catHint);
          }
          break;
        }
        case 'apply-scenario': {
          const sid = el.getAttribute('data-scenario') || '';
          this._applyScenarioPreset(sid);
          break;
        }
        case 'kpi-click': {
          const kpi = el.getAttribute('data-kpi') || '';
          this._handleKpiClick(kpi);
          break;
        }
        case 'jump-feed': {
          if (this.activeSubView !== 'overview') this.switchSubView('overview');
          setTimeout(() => {
            const target = document.getElementById('fpFeedSection') || document.getElementById('fpFeedGrid');
            if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 60);
          break;
        }
        case 'jump-filter-drawer': {
          if (this.activeSubView !== 'overview') {
            // 非總覽子分頁不把使用者踢回總覽，改平滑捲至當前子分頁頂部篩選／快速定位列
            const subPanel = document.getElementById(`fpSubView_${this.activeSubView}`);
            const subTarget = subPanel && (subPanel.querySelector('.fp-deep-anchor-bar, .fp-subview-banner') || subPanel);
            if (subTarget) subTarget.scrollIntoView({ behavior: 'smooth', block: 'start' });
            break;
          }
          this.mobileFiltersOpen = true;
          const panel = document.getElementById('fpFilterPanel');
          if (panel) {
            panel.classList.add('is-mobile-open');
            panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
          this._renderFilterBars();
          break;
        }
        case 'scroll-top':
          window.scrollTo({ top: 0, behavior: 'smooth' });
          break;
        case 'toggle-mobile-filters': {
          this.mobileFiltersOpen = !this.mobileFiltersOpen;
          const panel = document.getElementById('fpFilterPanel');
          if (panel) panel.classList.toggle('is-mobile-open', this.mobileFiltersOpen);
          this._renderFilterBars();
          break;
        }
        case 'dismiss-connect-bar': {
          this.connectDismissed = true;
          try { localStorage.setItem(STORAGE_KEYS.connectDismissed, '1'); } catch (_) {}
          this._renderOverviewTopCards();
          break;
        }
        case 'toggle-bookmark': {
          const postId = el.getAttribute('data-post-id');
          if (postId) {
            triggerHapticFeedback();
            const added = !this.bookmarks.has(postId);
            if (added) this.bookmarks.add(postId);
            else this.bookmarks.delete(postId);
            saveBookmarksSet(this.bookmarks);
            // 同步更新彈窗與背景動態牆所有相同 postId 的收藏按鈕狀態
            const safeSel = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(postId) : postId.replace(/"/g, '\\"');
            document.querySelectorAll(`[data-fp-action="toggle-bookmark"][data-post-id="${safeSel}"]`).forEach((btn) => {
              btn.classList.toggle('is-bookmarked', added);
              const inDetail = Boolean(btn.closest('#fpDetailModal'));
              btn.textContent = added ? '⭐ 已收藏' : (inDetail ? '☆ 收藏貼文' : '☆ 收藏');
            });
            this._renderFilterBars();
            if (this.filters.onlyBookmarked && !added) {
              this._renderFeed();
            } else {
              this._syncFeedHeadActionButtons(this._getFilteredPosts().slice(0, this.visibleLimit));
            }
            showToastMsg(added ? '已加入我的情報收藏' : '已取消收藏', 'info');
          }
          break;
        }
        case 'toggle-only-bookmarked':
          this.filters.onlyBookmarked = !this.filters.onlyBookmarked;
          this.activeScenario = '';
          this.visibleLimit = PAGE_SIZE;
          this._renderScenarioBar();
          this._renderFilterBars();
          this._renderFeed();
          break;
        case 'copy-post-summary': {
          const postId = el.getAttribute('data-post-id');
          const post = this.postsById.get(postId);
          if (post) this._copyPostSummary(post);
          break;
        }
        case 'batch-translate-visible': {
          triggerHapticFeedback();
          this._batchTranslateVisiblePosts(el);
          break;
        }
        case 'export-bookmarks-md': {
          triggerHapticFeedback();
          this._exportPocketItineraryMarkdown();
          break;
        }
        case 'toggle-translation-state': {
          const val = el.getAttribute('data-val') || 'all';
          this.filters.translationState = this.filters.translationState === val ? 'all' : val;
          this.activeScenario = '';
          this.visibleLimit = PAGE_SIZE;
          this._renderScenarioBar();
          this._renderFilterBars();
          this._renderFeed();
          break;
        }
        case 'filter-lang-spot': {
          const langVal = el.getAttribute('data-lang') || 'all';
          const spotIdVal = el.getAttribute('data-spot-id') || '';
          this.filters.lang = langVal;
          this.filters.spotId = spotIdVal;
          this.activeScenario = '';
          this.visibleLimit = PAGE_SIZE;
          if (this.activeSubView !== 'overview') this.switchSubView('overview', { skipScroll: true });
          this._renderScenarioBar();
          this._renderFilterBars();
          this._renderMapOverlays();
          this._renderSidePanel();
          this._renderFeed();
          setTimeout(() => {
            const feedSec = document.getElementById('fpFeedSection') || document.getElementById('fpFeedGrid');
            if (feedSec) feedSec.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 90);
          break;
        }
        case 'clear-single-filter': {
          const fk = el.getAttribute('data-filter-key') || '';
          this._clearSingleFilter(fk);
          break;
        }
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
            this._renderActiveSubView();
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
          this._renderFilterBars();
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
          if (this.filters.platform !== 'forum') this.filters.forumCountry = 'all';
          this.visibleLimit = PAGE_SIZE;
          this._renderFilterBars();
          this._renderRegionalForumsBar();
          this._renderFeed();
          break;
        case 'filter-forum-country': {
          const cc = el.getAttribute('data-val') || 'all';
          const sameActive = this.filters.platform === 'forum' && this.filters.forumCountry === cc;
          if (sameActive && cc === 'all') {
            // 再次點擊「全部各國論壇」即解除論壇篩選，回到全部來源，操作更直覺！
            this.filters.platform = 'all';
            this.filters.forumCountry = 'all';
          } else if (sameActive && cc !== 'all') {
            this.filters.forumCountry = 'all';
          } else {
            this.filters.platform = 'forum';
            this.filters.forumCountry = cc;
          }
          this.activeScenario = '';
          if (this.activeSubView !== 'overview') {
            this.switchSubView('overview');
          }
          this.visibleLimit = PAGE_SIZE;
          this._renderScenarioBar();
          this._renderFilterBars();
          this._renderRegionalForumsBar();
          this._renderFeed();
          setTimeout(() => {
            const feedHead = document.getElementById('fpFeedSection') || document.getElementById('fpFeedGrid');
            if (feedHead) feedHead.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 90);
          break;
        }
        case 'clear-forum-country':
          this.filters.forumCountry = 'all';
          this.visibleLimit = PAGE_SIZE;
          this._renderFilterBars();
          this._renderRegionalForumsBar();
          this._renderFeed();
          break;
        case 'open-forums-directory':
          this.switchSubView('demand');
          setTimeout(() => {
            const dirEl = document.getElementById('fpForumDirSection');
            if (dirEl) dirEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 140);
          break;
        case 'toggle-photos':
          this.filters.onlyPhotos = !this.filters.onlyPhotos;
          this.visibleLimit = PAGE_SIZE;
          this._renderFilterBars();
          this._renderFeed();
          break;
        case 'toggle-with-spots':
          this.filters.onlyWithSpots = !this.filters.onlyWithSpots;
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
          this.activeScenario = '';
          this.visibleLimit = PAGE_SIZE;
          this._closeModal('fpSpotModal');
          if (this.activeSubView !== 'overview') {
            this.switchSubView('overview');
          }
          this._renderScenarioBar();
          this._renderFilterBars();
          this._renderSidePanel();
          this._renderFeed();
          setTimeout(() => {
            const feedGrid = document.getElementById('fpFeedSection') || document.getElementById('fpFeedGrid');
            if (feedGrid) feedGrid.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 120);
          break;
        }
        case 'reset-filters':
          this.filters = { region: 'all', category: 'all', lang: 'all', platform: 'all', forumCountry: 'all', spotId: '', neighborhoodId: '', onlyPhotos: false, onlyWithSpots: false, onlyTrackable: false, onlyBookmarked: false, translationState: 'all', sort: 'latest', query: '' };
          this.activeScenario = '';
          const inp2 = document.getElementById('fpSearchInput');
          if (inp2) inp2.value = '';
          const clr2 = document.getElementById('fpSearchClear');
          if (clr2) clr2.hidden = true;
          this.visibleLimit = PAGE_SIZE;
          this._renderScenarioBar();
          this._renderFilterBars();
          this._renderRegionalForumsBar();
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
          if (spotId) {
            // 若從照片燈箱或深度詳情窗內點景點膠囊，先關閉外層視窗避免 z-index 遮住景點彈窗
            this._closeModal('fpPhotoModal');
            this._closeModal('fpDetailModal');
            this.openSpotModal(spotId);
          }
          break;
        }
        case 'open-spot-by-name': {
          const name = el.getAttribute('data-spot-name') || '';
          const matched = TAIWAN_SPOTS_CATALOG.find((s) => s.name.includes(name) || name.includes(s.name));
          if (matched) {
            this._closeModal('fpPhotoModal');
            this._closeModal('fpDetailModal');
            this.openSpotModal(matched.id);
          }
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
          if (post) {
            this._closeModal('fpDetailModal');
            this.openAuthorFootprint(post.author, post);
          }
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
          const zh = card.querySelector('.fp-text-zh-content');
          const currentlyClamped = (orig && orig.classList.contains('fp-text-clamped')) || (zh && zh.classList.contains('fp-text-clamped'));
          if (orig) orig.classList.toggle('fp-text-clamped', !currentlyClamped);
          if (zh) zh.classList.toggle('fp-text-clamped', !currentlyClamped);
          el.textContent = currentlyClamped ? '收合全文 ▲' : '展開全文 ▼';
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
          const postId = el.getAttribute('data-post-id') || '';
          this._translateInlineTarget(targetId, rawText, srcLang, el, postId);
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

      if (backendMeta && backendMeta.intel && typeof backendMeta.intel === 'object') {
        this.rawIntel = backendMeta.intel;
      }
      if (backendMeta && Array.isArray(backendMeta.regionalForums) && backendMeta.regionalForums.length > 0) {
        this.regionalForums = backendMeta.regionalForums;
      }
      this.intel = normalizeIntelPayload(this.rawIntel, this.posts, this.spotStatsMap);

      this._renderHeroStatusAndKpis();
      this._renderSubNavBadges();
      this._renderScenarioBar();
      this._renderOverviewTopCards();
      this._renderFilterBars();
      this._renderRegionalForumsBar();
      this._renderMapOverlays();
      this._renderSidePanel();
      this._renderFeed();
      this._renderActiveSubView();

      // 非本機快照若缺即時天氣或維基流量，背景非阻塞即時補齊（原生支援 CORS）
      this._enrichIntelLiveAsync();
    }

    async _enrichIntelLiveAsync() {
      if (this._intelEnrichInFlight) return;
      this._intelEnrichInFlight = true;
      try {
        let needReRender = false;
        if (isLocalNode && !this.rawIntel) {
          try {
            const resp = await fetchWithTimeout('/api/foreign-pulse/intel', { method: 'GET' }, 12000);
            if (resp.ok) {
              const j = await resp.json();
              if (j && j.intel) {
                this.rawIntel = j.intel;
                needReRender = true;
              }
            }
          } catch (_) {}
        }
        const tasks = [];
        if (!this.intel.taipeiWeather || !this.intel.taipeiWeather.isLive) {
          tasks.push(fetchLiveTaipeiWeather().then((w) => { if (w) needReRender = true; }));
        }
        if (!this.intel.searchDemand || !this.intel.searchDemand.wikiTrends || this.intel.searchDemand.wikiTrends.length === 0) {
          tasks.push(fetchLiveWikiTrendsClient().then((wt) => { if (wt && wt.length > 0) needReRender = true; }));
        }
        if (tasks.length > 0) {
          await Promise.allSettled(tasks);
        }
        if (needReRender && this.active) {
          this.intel = normalizeIntelPayload(this.rawIntel, this.posts, this.spotStatsMap);
          this._renderSubNavBadges();
          this._renderOverviewTopCards();
          this._renderActiveSubView();
        }
      } finally {
        this._intelEnrichInFlight = false;
      }
    }

    switchSubView(viewId, opts = {}) {
      if (!SUBVIEW_DEFS.some((s) => s.id === viewId)) return;
      if (!opts.skipScroll) triggerHapticFeedback();
      this.activeSubView = viewId;

      // 子分頁 2–7 進入緊湊 Hero 模式，省下 ~380px 讓該頁核心內容首屏即見；回到總覽展開完整 KPI Hero
      const heroEl = document.querySelector('#foreignPulseSection .fp-hero');
      if (heroEl) heroEl.classList.toggle('is-subview-compact', viewId !== 'overview');

      // 依子分頁更新 FAB 篩選鍵語意
      const fabFilterBtn = document.querySelector('#fpFabGroup .fp-fab-btn.is-filter');
      if (fabFilterBtn) {
        fabFilterBtn.title = viewId === 'overview' ? '開啟快速篩選' : '回到本頁快速定位／篩選列';
        fabFilterBtn.setAttribute('aria-label', fabFilterBtn.title);
      }

      for (let i = 0; i < SUBVIEW_DEFS.length; i++) {
        const id = SUBVIEW_DEFS[i].id;
        const isAct = id === viewId;
        const btn = document.getElementById(`fpSubNav_${id}`);
        if (btn) {
          btn.classList.toggle('active', isAct);
          btn.setAttribute('aria-selected', String(isAct));
        }
        const panel = document.getElementById(`fpSubView_${id}`);
        if (panel) panel.hidden = !isAct;
      }
      this._renderActiveSubView();

      if (!opts.skipUrlSync && global.monitorApp && typeof global.monitorApp.syncUrlQueryState === 'function') {
        global.monitorApp.syncUrlQueryState();
      }

      // 從底部黏性子分頁切換 Tab 時自動捲至子分頁列頂端，避免停在舊頁尾空看
      if (!opts.skipScroll) {
        requestAnimationFrame(() => {
          const subnavWrap = document.querySelector('#foreignPulseSection .fp-subnav-wrap');
          const topNav = document.querySelector('.top-nav');
          if (subnavWrap) {
            const navH = topNav ? Math.ceil(topNav.getBoundingClientRect().height || 54) : 54;
            const targetY = Math.max(0, subnavWrap.getBoundingClientRect().top + window.scrollY - navH - 6);
            if (Math.abs(window.scrollY - targetY) > 40) {
              window.scrollTo({ top: targetY, behavior: 'smooth' });
            }
          }
        });
      }

      if (viewId === 'overview' && this.mainMap) {
        requestAnimationFrame(() => { try { this.mainMap.invalidateSize(true); } catch (_) {} });
      }
      if (viewId === 'north') {
        requestAnimationFrame(() => {
          if (!this.northMap) {
            this._initNorthMap();
          } else {
            try { this.northMap.invalidateSize(true); } catch (_) {}
          }
        });
      }
    }

    _renderActiveSubView() {
      if (this.activeSubView === 'north') this._renderNorthView();
      else if (this.activeSubView === 'flights') this._renderFlightsView();
      else if (this.activeSubView === 'food') this._renderFoodView();
      else if (this.activeSubView === 'stay') this._renderStayView();
      else if (this.activeSubView === 'demand') this._renderDemandView();
      else if (this.activeSubView === 'deep') this._renderDeepTaiwanView();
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
          { icon: '💬', name: '各國論壇遊記', count: s.forum || 0 },
          { icon: '🦋', name: 'Bluesky', count: s.bluesky || 0 },
          { icon: '🐘', name: 'Mastodon', count: s.mastodon || 0 },
          { icon: '📷', name: 'Flickr 實拍', count: s.flickr || 0 },
          { icon: '🎬', name: 'YouTube 旅台', count: s.youtube || 0 },
          { icon: '📰', name: '國際旅遊媒體', count: (s.news || 0) + (s.reddit || 0) }
        ];
        if ((s.google || 0) > 0) {
          pills.unshift({ icon: '⭐', name: 'Google 地圖評論', count: s.google });
        }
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

    /* ---------------- 一鍵情境探索捷徑、KPI 互動與智慧搜尋跳轉 ---------------- */
    _renderScenarioBar() {
      const bar = document.getElementById('fpScenarioBar');
      if (!bar) return;
      bar.innerHTML = `
        <div class="fp-scenario-scroll">
          ${SCENARIO_PRESETS.map((sc) => `
            <button type="button" class="fp-scenario-chip fp-focusable ${this.activeScenario === sc.id ? 'active' : ''}" tabindex="0"
              data-fp-action="apply-scenario" data-scenario="${sc.id}">
              <span class="fp-sc-icon">${sc.icon}</span>
              <span class="fp-sc-text"><strong>${escapeHtml(sc.label)}</strong><small>${escapeHtml(sc.desc)}</small></span>
            </button>
          `).join('')}
          <button type="button" class="fp-scenario-chip is-jump fp-focusable" tabindex="0" data-fp-action="jump-feed">
            <span class="fp-sc-icon">⬇️</span>
            <span class="fp-sc-text"><strong>直達動態牆</strong><small>${this.posts.length > 0 ? `看最新 ${this.posts.length} 則` : '最新實拍貼文'}</small></span>
          </button>
        </div>
      `;
    }

    _applyScenarioPreset(sid) {
      triggerHapticFeedback();
      if (sid === 'arrivals') {
        this.activeScenario = sid;
        this.switchSubView('flights');
        return;
      }
      if (this.activeScenario === sid) {
        // 再點一次相同情境則恢復全部
        this.activeScenario = '';
        this.filters = { region: 'all', category: 'all', lang: 'all', platform: 'all', forumCountry: 'all', spotId: '', neighborhoodId: '', onlyPhotos: false, onlyWithSpots: false, onlyTrackable: false, onlyBookmarked: false, translationState: 'all', sort: 'latest', query: '' };
      } else {
        this.activeScenario = sid;
        this.filters = { region: 'all', category: 'all', lang: 'all', platform: 'all', forumCountry: 'all', spotId: '', neighborhoodId: '', onlyPhotos: false, onlyWithSpots: false, onlyTrackable: false, onlyBookmarked: false, translationState: 'all', sort: 'latest', query: '' };
        if (sid === 'hot-photos') {
          this.filters.onlyPhotos = true;
          this.filters.sort = 'hot';
        } else if (sid === 'forums-new') {
          this.filters.platform = 'forum';
          this.filters.sort = 'latest';
        } else if (sid === 'jp-food') {
          this.filters.lang = 'ja';
          this.filters.category = 'food';
        } else if (sid === 'kr-hot') {
          this.filters.lang = 'ko';
        } else if (sid === 'stay-hot') {
          this.filters.category = 'stay';
          this.filters.sort = 'hot';
        } else if (sid === 'trackable') {
          this.filters.onlyTrackable = true;
        }
      }
      const inp = document.getElementById('fpSearchInput');
      if (inp) inp.value = '';
      const clr = document.getElementById('fpSearchClear');
      if (clr) clr.hidden = true;
      this.visibleLimit = PAGE_SIZE;
      if (this.activeSubView !== 'overview') this.switchSubView('overview');
      this._renderScenarioBar();
      this._renderFilterBars();
      this._renderRegionalForumsBar();
      this._renderMapOverlays();
      this._renderSidePanel();
      this._renderFeed();
      setTimeout(() => {
        const target = document.getElementById('fpFeedSection') || document.getElementById('fpFeedGrid');
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 90);
    }

    _handleKpiClick(kpi) {
      triggerHapticFeedback();
      if (kpi === 'posts') {
        if (this.activeSubView !== 'overview') this.switchSubView('overview');
        const target = document.getElementById('fpFeedSection') || document.getElementById('fpFeedGrid');
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else if (kpi === 'top-spot') {
        const topSpot = this.rankedSpots.find((s) => s.postCount > 0) || this.rankedSpots[0];
        if (topSpot && topSpot.spot) this.openSpotModal(topSpot.spot.id);
      } else if (kpi === 'top-lang') {
        const topLang = this.langDistribution[0];
        if (topLang && topLang.group) {
          this.filters.lang = this.filters.lang === topLang.group ? 'all' : topLang.group;
          this.activeScenario = '';
          this.visibleLimit = PAGE_SIZE;
          if (this.activeSubView !== 'overview') this.switchSubView('overview');
          this._renderScenarioBar();
          this._renderFilterBars();
          this._renderSidePanel();
          this._renderFeed();
          const target = document.getElementById('fpFeedSection');
          if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      } else if (kpi === 'trackable') {
        this._applyScenarioPreset('trackable');
      }
    }

    _smartJumpFromSearchTerm(rawTerm, zhTerm, catHint) {
      const combined = `${rawTerm || ''} ${zhTerm || ''}`.trim();
      const matchedSpots = detectSpotsInText(combined);
      this.filters = { region: 'all', category: 'all', lang: 'all', platform: 'all', forumCountry: 'all', spotId: '', neighborhoodId: '', onlyPhotos: false, onlyWithSpots: false, onlyTrackable: false, onlyBookmarked: false, translationState: 'all', sort: 'latest', query: '' };
      this.activeScenario = '';
      let displayQuery = '';

      if (matchedSpots.length > 0) {
        this.filters.spotId = matchedSpots[0].id;
        showToastMsg(`已智慧對應景點「${matchedSpots[0].name}」並顯示最新動態`, 'info');
      } else {
        // 抽取核心台灣關鍵詞（避免 5 字以上外文整句直搜命中 0 筆）
        const kwCandidates = [
          '九份', '十分', '西門町', '台北101', '鼎泰豐', '小籠包', '牛肉麵', '滷肉飯', '珍珠奶茶', '豆漿', '阜杭',
          '夜市', '饒河', '士林', '寧夏', '永康街', '淡水', '北投', '溫泉', '信義', '中山', '大安', '台北車站',
          '大稻埕', '龍山寺', '故宮', '阿里山', '日月潭', '太魯閣', '台南', '高雄', '台中', '花蓮', '墾丁',
          '飯店', '住宿', '美食', '早餐', '捷運', '機捷', '高鐵', '台北', '台灣'
        ];
        const hitKw = kwCandidates.find((kw) => combined.includes(kw));
        if (hitKw) {
          displayQuery = hitKw;
          this.filters.query = hitKw;
        } else if (catHint && ['scenic', 'food', 'stay', 'transit'].includes(catHint)) {
          this.filters.category = catHint;
        } else {
          const shortToken = (zhTerm || rawTerm).split(/[\s　,、|/]+/).filter((t) => t.length >= 2)[0] || rawTerm;
          displayQuery = shortToken;
          this.filters.query = shortToken;
        }
        // 若精確關鍵字無命中，自動退回主題分類避免 0 筆死胡同
        if (this._getFilteredPosts().length === 0 && catHint && ['scenic', 'food', 'stay', 'transit'].includes(catHint)) {
          this.filters.query = '';
          displayQuery = '';
          this.filters.category = catHint;
        }
      }

      const sInp = document.getElementById('fpSearchInput');
      const sClr = document.getElementById('fpSearchClear');
      if (sInp) sInp.value = displayQuery;
      if (sClr) sClr.hidden = !displayQuery;
      this.visibleLimit = PAGE_SIZE;
      this.switchSubView('overview');
      this._renderScenarioBar();
      this._renderFilterBars();
      this._renderRegionalForumsBar();
      this._renderFeed();
      setTimeout(() => {
        const fg2 = document.getElementById('fpFeedSection') || document.getElementById('fpFeedGrid');
        if (fg2) fg2.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 110);
    }

    _filterByNeighborhoodId(nbId) {
      const nbs = (this.intel && this.intel.deepTaiwan && Array.isArray(this.intel.deepTaiwan.expatNeighborhoods))
        ? this.intel.deepTaiwan.expatNeighborhoods
        : [];
      const nb = nbs.find((x) => x.id === nbId);
      if (!nb) return;
      this.filters = {
        region: 'all',
        category: 'all',
        lang: 'all',
        platform: 'all',
        forumCountry: 'all',
        spotId: '',
        neighborhoodId: nbId,
        onlyPhotos: false,
        onlyWithSpots: false,
        onlyTrackable: false,
        onlyBookmarked: false,
        sort: 'latest',
        query: ''
      };
      this.activeScenario = '';
      const sInp = document.getElementById('fpSearchInput');
      const sClr = document.getElementById('fpSearchClear');
      if (sInp) sInp.value = '';
      if (sClr) sClr.hidden = true;
      this.visibleLimit = PAGE_SIZE;
      this.switchSubView('overview', { skipScroll: true });
      this._renderScenarioBar();
      this._renderFilterBars();
      this._renderRegionalForumsBar();
      this._renderFeed();
      showToastMsg(`已篩選「${nb.name}」站內多語提及動態`, 'info');
      setTimeout(() => {
        const fg = document.getElementById('fpFeedSection') || document.getElementById('fpFeedGrid');
        if (fg) fg.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 100);
    }

    _matchNeighborhoodPost(nb, p) {
      if (!nb || !Array.isArray(nb.keywords)) return false;
      const hayRaw = `${p.title || ''} ${p.text || ''} ${p.textZh || ''} ${(p.spots || []).map((s) => s.name).join(' ')}`;
      const hayLow = hayRaw.toLowerCase();
      for (let i = 0; i < nb.keywords.length; i++) {
        const kw = String(nb.keywords[i] || '');
        const kLow = kw.toLowerCase();
        if (!kLow) continue;
        if (kLow === '師大') {
          if (/(?:^|[^設工建料攝營護律會老國中大小])師大/.test(hayRaw)) return true;
          continue;
        }
        if (/^[a-z0-9\s.-]+$/i.test(kLow)) {
          const esc = kLow.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          if (new RegExp(`\\b${esc}\\b`, 'i').test(hayLow)) return true;
        } else if (hayLow.includes(kLow)) {
          return true;
        }
      }
      return false;
    }

    async _copyPlainText(text, successMsg) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
          showToastMsg(successMsg || '已複製至剪貼簿', 'success');
          return;
        }
      } catch (_) {}
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        showToastMsg(successMsg || '已複製至剪貼簿', 'success');
      } catch (_) {
        showToastMsg('瀏覽器不支援自動複製，請手動複製', 'warning');
      }
    }

    _countActiveFilters() {
      const f = this.filters;
      let n = 0;
      if (f.category && f.category !== 'all') n += 1;
      if (f.region && f.region !== 'all') n += 1;
      if (f.lang && f.lang !== 'all') n += 1;
      if (f.platform && f.platform !== 'all') n += 1;
      if (f.forumCountry && f.forumCountry !== 'all') n += 1;
      if (f.spotId) n += 1;
      if (f.neighborhoodId) n += 1;
      if (f.onlyPhotos) n += 1;
      if (f.onlyWithSpots) n += 1;
      if (f.onlyTrackable) n += 1;
      if (f.onlyBookmarked) n += 1;
      if (f.translationState && f.translationState !== 'all') n += 1;
      if (f.query) n += 1;
      return n;
    }

    _clearSingleFilter(key) {
      if (key === 'category') this.filters.category = 'all';
      else if (key === 'region') this.filters.region = 'all';
      else if (key === 'lang') this.filters.lang = 'all';
      else if (key === 'platform') { this.filters.platform = 'all'; this.filters.forumCountry = 'all'; }
      else if (key === 'forumCountry') this.filters.forumCountry = 'all';
      else if (key === 'spotId') this.filters.spotId = '';
      else if (key === 'neighborhoodId') this.filters.neighborhoodId = '';
      else if (key === 'onlyPhotos') this.filters.onlyPhotos = false;
      else if (key === 'onlyWithSpots') this.filters.onlyWithSpots = false;
      else if (key === 'onlyTrackable') this.filters.onlyTrackable = false;
      else if (key === 'onlyBookmarked') this.filters.onlyBookmarked = false;
      else if (key === 'translationState') this.filters.translationState = 'all';
      else if (key === 'query') {
        this.filters.query = '';
        const inp = document.getElementById('fpSearchInput');
        if (inp) inp.value = '';
        const clr = document.getElementById('fpSearchClear');
        if (clr) clr.hidden = true;
      }
      this.activeScenario = '';
      this.visibleLimit = PAGE_SIZE;
      this._renderScenarioBar();
      this._renderFilterBars();
      this._renderRegionalForumsBar();
      this._renderMapOverlays();
      this._renderSidePanel();
      this._renderFeed();
    }

    async _copyPostSummary(post) {
      const spotText = post.spots.length > 0 ? `【${post.spots.map((s) => s.name).join('／')}】` : '【台灣旅遊動態】';
      const bodyText = (post.textZh || post.text || '').replace(/\s+/g, ' ').slice(0, 180);
      const summary = `${spotText} ${post.flag} ${post.author.name} (${post.platformLabel})\n${bodyText}${post.url ? `\n原文連結：${post.url}` : ''}`;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(summary);
          showToastMsg('已複製情報摘要與原貼文連結，可直接貼上分享！', 'success');
          return;
        }
      } catch (_) {}
      try {
        const ta = document.createElement('textarea');
        ta.value = summary;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        showToastMsg('已複製情報摘要與原貼文連結！', 'success');
      } catch (_) {
        showToastMsg('瀏覽器不支援自動複製，請手動開啟原貼文', 'warning');
      }
    }

    _getActiveBookmarkCount() {
      if (!this.bookmarks || this.bookmarks.size === 0) return 0;
      if (!this.postsById || this.postsById.size === 0) return this.bookmarks.size;
      let count = 0;
      for (const id of this.bookmarks) {
        if (this.postsById.has(id)) count += 1;
      }
      return count;
    }

    _syncFeedHeadActionButtons(visibleSlice) {
      const batchBtn = document.getElementById('fpBtnBatchTranslate');
      if (batchBtn && !this._batchTranslating) {
        const untranslated = (Array.isArray(visibleSlice) ? visibleSlice : []).filter((p) => p && !p.textZh && p.text && p.text.trim().length > 0);
        const targetCount = Math.min(15, untranslated.length);
        batchBtn.disabled = targetCount === 0;
        batchBtn.textContent = targetCount > 0
          ? `⚡ 一鍵批次翻譯可視外語 (${targetCount})`
          : '✅ 可視貼文皆已翻妥';
      }
      const exportBtn = document.getElementById('fpBtnExportBookmarks');
      if (exportBtn) {
        const activeBm = this._getActiveBookmarkCount();
        exportBtn.textContent = activeBm > 0
          ? `📋 匯出口袋行程 (${activeBm} 則 MD)`
          : '📋 匯出口袋行程 (MD)';
      }
    }

    async _batchTranslateVisiblePosts(btnEl) {
      if (this._batchTranslating) return;
      const filtered = this._getFilteredPosts();
      const visible = filtered.slice(0, this.visibleLimit);
      const targets = visible.filter((p) => p && !p.textZh && p.text && p.text.trim().length > 0).slice(0, 15);
      if (targets.length === 0) {
        showToastMsg('目前可視範圍內的貼文都已完成繁體中文翻譯！', 'info');
        this._syncFeedHeadActionButtons(visible);
        return;
      }

      this._batchTranslating = true;
      const targetBtn = btnEl || document.getElementById('fpBtnBatchTranslate');
      if (targetBtn) {
        targetBtn.disabled = true;
        targetBtn.textContent = `⏳ 批次翻譯中 0/${targets.length}...`;
      }

      let done = 0;
      let okCount = 0;
      let cursor = 0;
      const concurrency = 3;

      const worker = async () => {
        while (cursor < targets.length) {
          const idx = cursor++;
          const post = targets[idx];
          try {
            const zh = await translateText(post.text, post.lang);
            if (zh) {
              post.textZh = zh;
              okCount += 1;
            }
          } catch (_) {}
          done += 1;
          if (targetBtn) {
            targetBtn.textContent = `⏳ 批次翻譯中 ${done}/${targets.length}...`;
          }
        }
      };

      try {
        await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
      } finally {
        this._batchTranslating = false;
      }

      if (okCount > 0 && this.displayMode === 'orig') {
        this.displayMode = 'bilingual';
        try { localStorage.setItem(STORAGE_KEYS.displayMode, 'bilingual'); } catch (_) {}
        document.querySelectorAll('.fp-seg-btn[data-fp-action="set-display"]').forEach((b) => {
          b.classList.toggle('active', b.getAttribute('data-mode') === 'bilingual');
        });
      }

      this._renderFeed();
      if (this.activeSubView === 'north' || this.activeSubView === 'food' || this.activeSubView === 'stay') {
        this._renderActiveSubView();
      }
      if (okCount > 0) {
        showToastMsg(`已完成 ${okCount}/${targets.length} 則外語貼文的繁體中文（台灣）批次翻譯！`, 'success');
      } else {
        showToastMsg('翻譯服務目前忙碌，請稍後再試或於「進階串接」設定 DeepL 金鑰', 'warning');
      }
    }

    async _exportPocketItineraryMarkdown() {
      const bookmarkedPosts = [];
      for (const id of this.bookmarks) {
        const p = this.postsById.get(id);
        if (p) bookmarkedPosts.push(p);
      }
      const usingBookmarks = bookmarkedPosts.length > 0;
      const sourcePosts = usingBookmarks
        ? bookmarkedPosts
        : this._getFilteredPosts().slice(0, 8);

      if (sourcePosts.length === 0) {
        showToastMsg('目前尚無可匯出的旅遊貼文，請先載入動態或放寬篩選條件', 'warning');
        return;
      }

      const nowStr = new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false });
      const spotMap = new Map();
      sourcePosts.forEach((p) => {
        (p.spots || []).forEach((s) => {
          if (s && s.name && !spotMap.has(s.name)) {
            spotMap.set(s.name, s);
          }
        });
      });

      const lines = [
        `# 🇹🇼 雙埔生活 × 台灣國際旅人口袋行程清單`,
        '',
        `- **匯出模式**：${usingBookmarks ? `我的收藏情報（共 ${sourcePosts.length} 則）` : `目前篩選精選前 ${sourcePosts.length} 則`}`,
        `- **匯出時間**：${nowStr}（台灣時間）`,
        ''
      ];

      if (spotMap.size > 0) {
        lines.push('## 📍 熱門打卡景點快查（含 Google 地圖）', '');
        for (const [name, sp] of spotMap.entries()) {
          const regionLabel = (REGION_META[sp.region] && REGION_META[sp.region].label) ? `（${REGION_META[sp.region].label}）` : '';
          const mapUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name + ' 台灣')}`;
          lines.push(`- **${name}**${regionLabel} — [開啟 Google 地圖](${mapUrl})`);
        }
        lines.push('');
      }

      lines.push('## 📝 精選外國旅人實地情報', '');
      sourcePosts.forEach((p, idx) => {
        const spotTag = (p.spots && p.spots.length > 0)
          ? p.spots.map((s) => s.name).join('、')
          : '台灣自由行';
        const body = (p.textZh || p.text || '').replace(/\s+/g, ' ').trim().slice(0, 260);
        const safeUrl = sanitizeHttpUrl(p.url);
        lines.push(`### ${idx + 1}. ${p.flag || '🌏'} ${p.title || spotTag}`);
        lines.push(`- **來源**：${p.author?.name || '旅人'}（${p.platformLabel || p.platform || '社群'}）`);
        lines.push(`- **關聯景點**：${spotTag}`);
        if (body) lines.push(`- **摘要**：${body}`);
        if (safeUrl) lines.push(`- **原貼文**：${safeUrl}`);
        lines.push('');
      });

      const mdContent = lines.join('\n');
      const dateTag = new Date().toISOString().slice(0, 10);
      const mdFilename = `taiwan-pocket-itinerary-${dateTag}.md`;
      const expBtn = document.getElementById('fpBtnExportBookmarks');
      const flashBtn = (label) => {
        if (!expBtn) return;
        const prev = expBtn.textContent;
        expBtn.textContent = label;
        setTimeout(() => {
          if (expBtn.textContent === label) expBtn.textContent = prev;
        }, 2200);
      };

      if (global.AndroidBridge && typeof global.AndroidBridge.saveTextFile === 'function') {
        try {
          if (global.AndroidBridge.saveTextFile(mdContent, mdFilename, 'text/markdown')) {
            flashBtn('📥 已存至下載！');
            showToastMsg(`已將 ${sourcePosts.length} 則口袋行程 Markdown 存入系統「下載」資料夾：${mdFilename}`, 'success', 4500);
            return;
          }
        } catch (_) {}
      }

      let copied = false;
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          copied = await Promise.race([
            navigator.clipboard.writeText(mdContent).then(() => true).catch(() => false),
            new Promise((resolve) => setTimeout(() => resolve(false), 600))
          ]);
        }
      } catch (_) {}

      if (!copied) {
        try {
          const ta = document.createElement('textarea');
          ta.value = mdContent;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.left = '-9999px';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          copied = Boolean(document.execCommand('copy'));
          document.body.removeChild(ta);
        } catch (_) {}
      }

      if (copied) {
        flashBtn('✅ 已複製 Markdown！');
        showToastMsg(`已複製 ${sourcePosts.length} 則口袋行程 Markdown（含 ${spotMap.size} 個地圖連結），可直接貼入 Notion／LINE！`, 'success', 4500);
        return;
      }

      // 剪貼簿不可用時自動下載 .md 檔案
      try {
        const blob = new Blob([mdContent], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = mdFilename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
        flashBtn('📥 已下載 .md！');
        showToastMsg(`已下載口袋行程清單（${sourcePosts.length} 則 Markdown 檔案）！`, 'success', 4500);
      } catch (_) {
        showToastMsg('無法複製或下載行程清單，請確認瀏覽器權限', 'warning');
      }
    }

    _toggleMapInteraction(which) {
      const isMain = which === 'main';
      const map = isMain ? this.mainMap : this.northMap;
      const btnId = isMain ? 'fpBtnToggleMapDrag' : 'fpBtnToggleNorthDrag';
      if (!map) return;
      const next = isMain ? !this.mainMapInteractive : !this.northMapInteractive;
      if (isMain) this.mainMapInteractive = next;
      else this.northMapInteractive = next;
      try {
        if (next) {
          map.dragging.enable();
          map.scrollWheelZoom.enable();
        } else {
          map.dragging.disable();
          map.scrollWheelZoom.disable();
        }
      } catch (_) {}
      const btn = document.getElementById(btnId);
      if (btn) {
        btn.classList.toggle('active', next);
        btn.textContent = next ? '🔓 拖曳中（點此鎖定滑頁）' : '🔒 拖曳地圖';
      }
      showToastMsg(next ? '已解鎖地圖拖曳與縮放' : '已鎖定地圖，單指可順暢滑動頁面', 'info');
    }

    /* ---------------- 渲染多維度篩選膠囊列 ---------------- */
    _renderFilterBars() {
      const activeCnt = this._countActiveFilters();
      const activeBmCnt = this._getActiveBookmarkCount();
      const mobBar = document.getElementById('fpMobileFilterBar');
      if (mobBar) {
        mobBar.innerHTML = `
          <button type="button" class="fp-pill is-drawer-trigger fp-focusable ${this.mobileFiltersOpen || activeCnt > 0 ? 'active' : ''}" tabindex="0"
            data-fp-action="toggle-mobile-filters" aria-expanded="${this.mobileFiltersOpen ? 'true' : 'false'}">
            🎛️ 篩選條件${activeCnt > 0 ? ` (${activeCnt})` : ''} ${this.mobileFiltersOpen ? '▲' : '▾'}
          </button>
          <button type="button" class="fp-pill is-toggle fp-focusable ${this.filters.onlyPhotos ? 'active' : ''}" tabindex="0" data-fp-action="toggle-photos">📷 實拍</button>
          <button type="button" class="fp-pill fp-focusable ${this.filters.sort === 'hot' ? 'active' : ''}" tabindex="0"
            data-fp-action="set-sort" data-val="${this.filters.sort === 'hot' ? 'latest' : 'hot'}">
            ${this.filters.sort === 'hot' ? '🔥 熱度' : '🕒 最新'}
          </button>
          ${activeBmCnt > 0 ? `<button type="button" class="fp-pill is-toggle fp-focusable ${this.filters.onlyBookmarked ? 'active' : ''}" tabindex="0" data-fp-action="toggle-only-bookmarked">⭐ ${activeBmCnt}</button>` : ''}
          ${activeCnt > 0 ? `<button type="button" class="fp-pill fp-focusable" tabindex="0" data-fp-action="reset-filters">✕ 清除</button>` : ''}
        `;
      }

      const catWrap = document.getElementById('fpCategoryPills');
      if (catWrap) {
        const cats = ['all', 'scenic', 'food', 'stay', 'transit', 'general'];
        catWrap.innerHTML = cats.map((cid) => {
          const cm = CATEGORY_META[cid] || CATEGORY_META.all;
          const cnt = cid === 'all' ? this.posts.length : this.posts.filter((p) => p.category === cid).length;
          return `
            <button type="button" class="fp-pill fp-focusable ${this.filters.category === cid ? 'active' : ''}" tabindex="0"
              data-fp-action="filter-category" data-val="${cid}">${cm.icon} ${escapeHtml(cm.label)}${cnt > 0 ? ` (${cnt})` : ''}</button>
          `;
        }).join('');
      }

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
        const s = this.sourceStats || {};
        const plats = [
          { id: 'all', label: '全部來源' },
          { id: 'forum', label: `💬 各國論壇／遊記${s.forum ? ` (${s.forum})` : ''}` },
          { id: 'google', label: `⭐ Google 地圖評論${s.google ? ` (${s.google})` : ''}` },
          { id: 'youtube', label: `🎬 YouTube 實拍${s.youtube ? ` (${s.youtube})` : ''}` },
          { id: 'bluesky', label: `🦋 Bluesky${s.bluesky ? ` (${s.bluesky})` : ''}` },
          { id: 'mastodon', label: `🐘 Mastodon${s.mastodon ? ` (${s.mastodon})` : ''}` },
          { id: 'flickr', label: `📷 Flickr 實拍${s.flickr ? ` (${s.flickr})` : ''}` },
          { id: 'media', label: `📰 國際旅遊媒體${(s.news || 0) + (s.reddit || 0) > 0 ? ` (${(s.news || 0) + (s.reddit || 0)})` : ''}` }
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
        const activeForumEntry = this.filters.forumCountry && this.filters.forumCountry !== 'all'
          ? (this.regionalForums || FALLBACK_REGIONAL_FORUMS).find((rf) => rf.countryCode === this.filters.forumCountry)
          : null;
        const forumChip = activeForumEntry
          ? `<span class="fp-active-spot-chip">💬 論壇區：${escapeHtml(activeForumEntry.flag)} ${escapeHtml(activeForumEntry.countryName)} <button type="button" class="fp-focusable" tabindex="0" data-fp-action="clear-forum-country" aria-label="清除論壇國家篩選">&times;</button></span>`
          : '';
        const untransCnt = this.posts.filter((p) => p && !p.textZh && p.text && p.text.trim().length > 0).length;
        const transCnt = this.posts.length - untransCnt;
        quickWrap.innerHTML = `
          <button type="button" class="fp-pill is-toggle fp-focusable ${this.filters.onlyPhotos ? 'active' : ''}" tabindex="0" data-fp-action="toggle-photos">📷 僅看有實拍照片</button>
          <button type="button" class="fp-pill is-toggle fp-focusable ${this.filters.onlyWithSpots ? 'active' : ''}" tabindex="0" data-fp-action="toggle-with-spots">📍 僅看有景點標記</button>
          <button type="button" class="fp-pill is-toggle fp-focusable ${this.filters.onlyTrackable ? 'active' : ''}" tabindex="0" data-fp-action="toggle-trackable">🌍 僅看可追蹤世界動向</button>
          <button type="button" class="fp-pill is-toggle fp-focusable ${this.filters.onlyBookmarked ? 'active' : ''}" tabindex="0" data-fp-action="toggle-only-bookmarked">⭐ 我的收藏 (${activeBmCnt})</button>
          <button type="button" class="fp-pill is-toggle fp-focusable ${this.filters.translationState === 'untranslated' ? 'active' : ''}" tabindex="0" data-fp-action="toggle-translation-state" data-val="untranslated">✨ 待翻譯外語 (${untransCnt})</button>
          <button type="button" class="fp-pill is-toggle fp-focusable ${this.filters.translationState === 'translated' ? 'active' : ''}" tabindex="0" data-fp-action="toggle-translation-state" data-val="translated">🇹🇼 已翻繁中 (${transCnt})</button>
          <button type="button" class="fp-pill fp-focusable ${this.filters.sort === 'latest' ? 'active' : ''}" tabindex="0" data-fp-action="set-sort" data-val="latest">🕒 依最新排序</button>
          <button type="button" class="fp-pill fp-focusable ${this.filters.sort === 'hot' ? 'active' : ''}" tabindex="0" data-fp-action="set-sort" data-val="hot">🔥 依熱度排序</button>
          ${spotChip}
          ${forumChip}
        `;
      }
    }

    /* ---------------- 渲染各國當地熱門旅遊論壇快門列 ---------------- */
    _renderRegionalForumsBar() {
      const bar = document.getElementById('fpRegionalForumsBar');
      if (!bar) return;
      const dirs = Array.isArray(this.regionalForums) && this.regionalForums.length > 0
        ? this.regionalForums
        : FALLBACK_REGIONAL_FORUMS;
      const forumPosts = this.posts.filter((p) => p.platform === 'forum');
      const countByCc = {};
      for (let i = 0; i < forumPosts.length; i++) {
        const cc = forumPosts[i].forumCountry || 'OTHER';
        countByCc[cc] = (countByCc[cc] || 0) + 1;
      }

      bar.innerHTML = `
        <div class="fp-forum-strip-head">
          <div class="fp-forum-strip-title">
            <span>💬 各國當地熱門旅遊論壇 ＆ 住宿訂房網實評直擊</span>
            <span class="fp-feed-count-badge">${forumPosts.length} 則即時遊記＆宿評</span>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" data-fp-action="open-forum-detail" data-cc="${escapeHtml(this.filters.forumCountry && this.filters.forumCountry !== 'all' ? this.filters.forumCountry : 'OTA_STAY')}">
              🔎 展開論壇＆訂房實評明細
            </button>
            <button type="button" class="fp-btn fp-btn-sm fp-forum-dir-btn fp-focusable" tabindex="0" data-fp-action="open-forums-directory">
              🌐 ${dirs.length} 區直達入口 →
            </button>
          </div>
        </div>
        <div class="fp-forum-chips-scroll">
          <button type="button" class="fp-forum-chip fp-focusable ${this.filters.platform === 'forum' && this.filters.forumCountry === 'all' ? 'active' : ''}" tabindex="0"
            data-fp-action="filter-forum-country" data-val="all">
            <span class="fp-fc-flag">🌏</span>
            <span class="fp-fc-main"><strong>全部各國論壇＆訂房網</strong><small>Agoda・易遊網・note.com・RunHotel・Forumosa・歐澳</small></span>
            <span class="fp-fc-cnt">${forumPosts.length}</span>
          </button>
          ${dirs.map((d) => {
            const cnt = countByCc[d.countryCode] || 0;
            const active = this.filters.platform === 'forum' && this.filters.forumCountry === d.countryCode;
            const sub = (d.liveFeeds && d.liveFeeds[0]) ? d.liveFeeds[0] : d.countryName;
            return `
              <button type="button" class="fp-forum-chip fp-focusable ${active ? 'active' : ''}" tabindex="0"
                data-fp-action="filter-forum-country" data-val="${escapeHtml(d.countryCode)}">
                <span class="fp-fc-flag">${escapeHtml(d.flag)}</span>
                <span class="fp-fc-main"><strong>${escapeHtml(d.countryName)}</strong><small>${escapeHtml(sub)}</small></span>
                <span class="fp-fc-cnt">${cnt}</span>
              </button>
            `;
          }).join('')}
        </div>
      `;
    }

    /* ---------------- 初始化與更新 Leaflet 台灣主地圖 ---------------- */
    async _initMainMap() {
      const container = document.getElementById('fpTaiwanMap');
      if (!container || this.mainMap || this._mainMapInFlight) return;
      this._mainMapInFlight = true;
      try {
        const L = typeof global.ensureLeafletLoaded === 'function'
          ? await global.ensureLeafletLoaded()
          : global.L;
        if (!L || this.mainMap) return;

        const isTouchCoarse = Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
        this.mainMapInteractive = !isTouchCoarse;
        this.mainMap = L.map(container, {
          center: [23.75, 120.95],
          zoom: 7.4,
          zoomSnap: 0.2,
          minZoom: 6,
          maxZoom: 16,
          scrollWheelZoom: false,
          dragging: !isTouchCoarse
        });
        // 桌機點擊地圖啟用滾輪縮放、滑出後自動關閉，杜絕捲動頁面被地圖吃掉
        this.mainMap.on('focus click', () => {
          if (!isTouchCoarse && this.mainMap) this.mainMap.scrollWheelZoom.enable();
        });
        this.mainMap.on('mouseout', () => {
          if (!isTouchCoarse && this.mainMap) this.mainMap.scrollWheelZoom.disable();
        });
        const dragBtn = document.getElementById('fpBtnToggleMapDrag');
        if (dragBtn) {
          dragBtn.hidden = !isTouchCoarse;
          dragBtn.classList.toggle('active', this.mainMapInteractive);
        }
        this.mainTileLayer = this._createTileLayer(L, this._getCurrentTheme()).addTo(this.mainMap);
        this.corridorLayer = L.layerGroup().addTo(this.mainMap);
        this.hotspotLayer = L.layerGroup().addTo(this.mainMap);
        this._renderMapOverlays();
        setTimeout(() => {
          if (this.mainMap) this.mainMap.invalidateSize(true);
        }, 220);
      } catch (err) {
        console.warn('[ForeignPulse] Leaflet 載入失敗:', err);
      } finally {
        this._mainMapInFlight = false;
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
              <span class="fp-tooltip-cta">點擊開啟景點詳情、4K 實況與評論 ↗</span>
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
        // 分頁 B: 即時社群語系聲量 + 各國客群即時最愛景點 Top 3 + 官方來台客源國基準
        const maxLangCount = Math.max(1, ...this.langDistribution.map((d) => d.count));
        const liveCohortGroups = [
          { group: 'ja', flag: '🇯🇵', label: '日語客群即時熱點' },
          { group: 'ko', flag: '🇰🇷', label: '韓語客群即時熱點' },
          { group: 'en', flag: '🇺🇸', label: '英語客群即時熱點' },
          { group: 'th', flag: '🇹🇭', label: '泰語客群即時熱點' }
        ].map((cg) => {
          const spotMap = new Map();
          this.posts.forEach((p) => {
            if (!p || p.langGroup !== cg.group || !Array.isArray(p.spots)) return;
            p.spots.forEach((sp) => {
              if (!sp || !sp.id) return;
              const cur = spotMap.get(sp.id) || { id: sp.id, name: sp.name, count: 0 };
              cur.count += 1;
              spotMap.set(sp.id, cur);
            });
          });
          const top3 = Array.from(spotMap.values()).sort((a, b) => b.count - a.count).slice(0, 3);
          return { ...cg, top3 };
        }).filter((cg) => cg.top3.length > 0);

        const liveCohortHtml = liveCohortGroups.length > 0 ? `
          <div class="fp-analytics-block">
            <div class="fp-analytics-title">
              <span>🔥 各語系旅人此刻最愛打卡 Top 3（點擊直篩雙條件）</span>
            </div>
            ${liveCohortGroups.map((cg) => `
              <div class="fp-official-card">
                <div class="fp-bar-head">
                  <span>${cg.flag} ${escapeHtml(cg.label)}</span>
                  <span style="font-size:0.7rem;opacity:0.72;">即時貼文交叉統計</span>
                </div>
                <div class="fp-official-tags">
                  ${cg.top3.map((sp) => `
                    <button type="button" class="fp-mini-tag fp-focusable" tabindex="0"
                      data-fp-action="filter-lang-spot" data-lang="${escapeHtml(cg.group)}" data-spot-id="${escapeHtml(sp.id)}">
                      📍 ${escapeHtml(sp.name)} (${sp.count})
                    </button>
                  `).join('')}
                </div>
              </div>
            `).join('')}
          </div>
        ` : '';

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

          ${liveCohortHtml}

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
      const activeNb = f.neighborhoodId && this.intel && this.intel.deepTaiwan && Array.isArray(this.intel.deepTaiwan.expatNeighborhoods)
        ? this.intel.deepTaiwan.expatNeighborhoods.find((x) => x.id === f.neighborhoodId)
        : null;
      const filtered = this.posts.filter((p) => {
        if (f.category && f.category !== 'all' && p.category !== f.category) return false;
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
        if (f.forumCountry && f.forumCountry !== 'all') {
          if (p.platform !== 'forum' || p.forumCountry !== f.forumCountry) return false;
        }
        if (f.spotId && !p.spots.some((s) => s.id === f.spotId)) return false;
        if (activeNb && !this._matchNeighborhoodPost(activeNb, p)) return false;
        if (f.onlyPhotos && p.images.length === 0) return false;
        if (f.onlyWithSpots && p.spots.length === 0) return false;
        if (f.onlyTrackable && !p.author.trackable) return false;
        if (f.onlyBookmarked && !this.bookmarks.has(p.id)) return false;
        if (f.translationState === 'untranslated' && (p.textZh || !p.text || !p.text.trim())) return false;
        if (f.translationState === 'translated' && !p.textZh) return false;
        if (q) {
          const hay = `${p.title || ''} ${p.text} ${p.textZh} ${p.author.name} ${p.author.handle} ${p.spots.map((s) => `${s.name} ${s.en} ${s.city}`).join(' ')} ${p.tags.join(' ')}`.toLowerCase();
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

    _renderActiveFilterBar(filteredCount) {
      const bar = document.getElementById('fpActiveFilterBar');
      if (!bar) return;
      const f = this.filters;
      const chips = [];
      if (f.category && f.category !== 'all') {
        const cm = CATEGORY_META[f.category];
        chips.push({ key: 'category', label: `${cm ? cm.icon + ' ' + cm.label : f.category}` });
      }
      if (f.region && f.region !== 'all') {
        const rm = REGION_META[f.region];
        chips.push({ key: 'region', label: `📍 ${rm ? rm.label : f.region}` });
      }
      if (f.lang && f.lang !== 'all') {
        chips.push({ key: 'lang', label: `🗣️ ${this._groupLabel(f.lang)}` });
      }
      if (f.platform && f.platform !== 'all') {
        const pm = f.platform === 'media' ? { icon: '📰', label: '國際旅遊媒體' } : PLATFORM_META[f.platform];
        chips.push({ key: 'platform', label: `${pm ? pm.icon + ' ' + pm.label : f.platform}` });
      }
      if (f.forumCountry && f.forumCountry !== 'all') {
        const rf = (this.regionalForums || FALLBACK_REGIONAL_FORUMS).find((x) => x.countryCode === f.forumCountry);
        chips.push({ key: 'forumCountry', label: `💬 ${rf ? rf.flag + ' ' + rf.countryName : f.forumCountry}` });
      }
      if (f.spotId && SPOTS_BY_ID.has(f.spotId)) {
        chips.push({ key: 'spotId', label: `📍 ${SPOTS_BY_ID.get(f.spotId).name}` });
      }
      if (f.neighborhoodId && this.intel && this.intel.deepTaiwan && Array.isArray(this.intel.deepTaiwan.expatNeighborhoods)) {
        const nb = this.intel.deepTaiwan.expatNeighborhoods.find((x) => x.id === f.neighborhoodId);
        if (nb) chips.push({ key: 'neighborhoodId', label: `🏘️ ${nb.name}` });
      }
      if (f.onlyPhotos) chips.push({ key: 'onlyPhotos', label: '📷 僅看實拍' });
      if (f.onlyWithSpots) chips.push({ key: 'onlyWithSpots', label: '📍 僅看有景點標記' });
      if (f.onlyTrackable) chips.push({ key: 'onlyTrackable', label: '🌍 可追蹤世界動向' });
      if (f.onlyBookmarked) chips.push({ key: 'onlyBookmarked', label: '⭐ 我的收藏' });
      if (f.translationState === 'untranslated') chips.push({ key: 'translationState', label: '✨ 僅看待翻譯外語' });
      if (f.translationState === 'translated') chips.push({ key: 'translationState', label: '🇹🇼 僅看已翻繁中' });
      if (f.query) chips.push({ key: 'query', label: `🔍「${f.query}」` });

      if (chips.length === 0) {
        bar.hidden = true;
        bar.innerHTML = '';
        return;
      }
      bar.hidden = false;
      bar.innerHTML = `
        <span class="fp-afb-title">🎯 目前篩選（共 ${filteredCount} 則）：</span>
        <div class="fp-afb-chips">
          ${chips.map((c) => `
            <span class="fp-active-spot-chip">${escapeHtml(c.label)} <button type="button" class="fp-focusable" tabindex="0" data-fp-action="clear-single-filter" data-filter-key="${c.key}" aria-label="移除${escapeHtml(c.label)}">&times;</button></span>
          `).join('')}
        </div>
        <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="reset-filters">✕ 清除全部</button>
      `;
    }

    _renderFeed() {
      const grid = document.getElementById('fpFeedGrid');
      const countBadge = document.getElementById('fpFeedCountBadge');
      const loadMoreWrap = document.getElementById('fpLoadMoreWrap');
      if (!grid) return;

      const filtered = this._getFilteredPosts();
      if (countBadge) countBadge.textContent = `${filtered.length} 則動態`;
      this._renderActiveFilterBar(filtered.length);

      if (filtered.length === 0) {
        this._syncFeedHeadActionButtons([]);
        if (loadMoreWrap) loadMoreWrap.hidden = true;
        const activeCnt = this._countActiveFilters();
        grid.innerHTML = `
          <div class="fp-empty-state">
            <div style="font-size:2rem;">${this.loadError ? '📡' : '🔍'}</div>
            <h3>${this.loadError ? '暫時無法取得即時社群動態' : '目前篩選條件下尚無符合的旅人貼文'}</h3>
            <p style="font-size:0.84rem;margin-bottom:14px;">${escapeHtml(this.loadError || (activeCnt > 0 ? `您目前已套用 ${activeCnt} 個篩選條件，可點擊上方單一標籤「×」放寬條件，或一鍵重置查看全部 ${this.posts.length} 則動態。` : '請點擊「即時更新」同步最新貼文。'))}</p>
            <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">
              ${activeCnt > 0 ? `<button type="button" class="fp-btn fp-btn-primary fp-focusable" tabindex="0" data-fp-action="reset-filters">✕ 清除所有篩選（看全部 ${this.posts.length} 則）</button>` : ''}
              <button type="button" class="fp-btn fp-focusable" tabindex="0" data-fp-action="refresh">🔄 重新抓取即時動態</button>
            </div>
          </div>
        `;
        return;
      }

      const slice = filtered.slice(0, this.visibleLimit);
      this._syncFeedHeadActionButtons(slice);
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
      const fallbackAvatarText = escapeHtml(p.flag || initialChar);
      const avatarHtml = p.author.avatar
        ? `<img class="fp-avatar" src="${escapeHtml(resolveImageUrl(p.author.avatar, false))}" alt="${escapeHtml(p.author.name)}" data-fallback="${fallbackAvatarText}" referrerpolicy="no-referrer" loading="lazy" onerror="this.onerror=null;var sp=document.createElement('span');sp.className='fp-avatar';sp.textContent=this.dataset.fallback||'🌐';this.replaceWith(sp);" />`
        : `<span class="fp-avatar" aria-hidden="true">${fallbackAvatarText}</span>`;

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
                    onerror="if(this.dataset.proxyUrl && !this.dataset.retried){this.dataset.retried='1';this.src=this.dataset.proxyUrl;}else{this.onerror=null;var btn=this.closest('.fp-photo-thumb-btn');if(btn){var g=btn.parentElement;btn.remove();if(g){if(g.children.length===0){g.remove();}else{g.className='fp-photo-grid count-'+Math.min(4,g.children.length);}}}}" />
                </button>
              `;
            }).join('')}
          </div>`
        : '';

      const hasTitle = Boolean(p.title);
      let origBodyText = p.text;
      if (hasTitle && origBodyText.startsWith(p.title)) {
        origBodyText = origBodyText.slice(p.title.length).replace(/^[\s\n\-–—|｜:：]+/, '').trim();
      }
      const isLongText = (p.textZh && p.textZh.length > 135) || (origBodyText && origBodyText.length > 165);
      // 若原文與繁中譯文內容相同（例如原文即繁體中文），雙語模式自動不重複印出兩份相同文字
      const normCmp = (s) => String(s || '').replace(/[\s\p{P}]+/gu, '').toLowerCase();
      const zhSameAsOrig = Boolean(p.textZh && origBodyText && normCmp(p.textZh) === normCmp(origBodyText));
      const zhSameAsTitle = Boolean(p.textZh && hasTitle && !origBodyText && normCmp(p.textZh) === normCmp(p.title));
      const showZh = this.displayMode !== 'orig' && !(this.displayMode === 'bilingual' && (zhSameAsOrig || zhSameAsTitle));
      const showOrig = this.displayMode !== 'zh' || !p.textZh;

      const titleHtml = hasTitle
        ? `<h3 class="fp-post-title is-clickable fp-focusable" tabindex="0" role="button" data-fp-action="open-post-detail" data-post-id="${safePostId}" title="點擊展開完整雙語內容與深度分析">${escapeHtml(p.title)}</h3>`
        : '';

      const zhBlockHtml = showZh
        ? (p.textZh
            ? `<div class="fp-text-zh-box" id="fpPostZh_${safePostId}">
                <div class="fp-text-label"><span>🇹🇼 繁體中文（台灣）翻譯</span></div>
                <div class="fp-text-zh-content ${isLongText ? 'fp-text-clamped' : ''}">${escapeHtml(p.textZh)}</div>
              </div>`
            : `<div class="fp-post-zh-slot" id="fpPostZh_${safePostId}"></div>`)
        : '';

      const origBlockHtml = showOrig && origBodyText
        ? `<div class="fp-text-orig ${isLongText ? 'fp-text-clamped' : ''}">${escapeHtml(origBodyText)}</div>`
        : '';

      const expandBtnHtml = isLongText
        ? `<button type="button" class="fp-expand-btn fp-focusable" tabindex="0" data-fp-action="toggle-expand">展開全文 ▼</button>`
        : '';

      const metricsArr = [];
      if (p.metrics.likes > 0) metricsArr.push(`❤️ ${p.metrics.likes}`);
      if (p.metrics.reposts > 0) metricsArr.push(`🔁 ${p.metrics.reposts}`);
      if (p.metrics.replies > 0) metricsArr.push(`💬 ${p.metrics.replies}`);

      const safeProfileUrl = sanitizeHttpUrl(p.author.profileUrl);
      const trackBtnHtml = p.author.trackable
        ? `<button type="button" class="fp-btn fp-btn-sm fp-btn-footprint fp-focusable" tabindex="0"
            data-fp-action="open-author" data-post-id="${safePostId}">
            🌍 世界動向
          </button>`
        : (safeProfileUrl
            ? `<a class="fp-btn fp-btn-sm fp-focusable" tabindex="0" href="${escapeHtml(safeProfileUrl)}" target="_blank" rel="noopener noreferrer">👤 來源頁</a>`
            : '');

      const translateBtnHtml = !p.textZh
        ? `<button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="translate-post" data-post-id="${safePostId}">✨ 翻譯繁中</button>`
        : '';

      const isSaved = this.bookmarks.has(p.id);
      const bookmarkBtnHtml = `<button type="button" class="fp-btn fp-btn-sm fp-btn-bookmark ${isSaved ? 'is-bookmarked' : ''} fp-focusable" tabindex="0" data-fp-action="toggle-bookmark" data-post-id="${safePostId}" title="收藏此情報">${isSaved ? '⭐ 已收藏' : '☆ 收藏'}</button>`;
      const copyBtnHtml = `<button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="copy-post-summary" data-post-id="${safePostId}" title="複製繁中摘要與連結分享">📋 複製</button>`;

      const safePostUrl = sanitizeHttpUrl(p.url);
      const extLinkHtml = safePostUrl
        ? `<a class="fp-btn fp-btn-sm fp-focusable" tabindex="0" href="${escapeHtml(safePostUrl)}" target="_blank" rel="noopener noreferrer">↗ 原文</a>`
        : '';

      // 若論壇平台標籤已帶國旗 Emoji，語系標籤不重複印同一面國旗
      const platHasFlag = /[\u{1F1E6}-\u{1F1FF}]{2}/u.test(p.platformLabel || '');
      const cm = CATEGORY_META[p.category] || CATEGORY_META.general;
      const platFilterVal = (p.platform === 'news' || p.platform === 'reddit') ? 'media' : p.platform;

      const otaBadgeHtml = p.otaPlatform
        ? `<span class="fp-ota-pill">🏨 ${escapeHtml(p.otaPlatform)}</span>`
        : '';
      const detailBtnHtml = `<button type="button" class="fp-btn fp-btn-sm fp-btn-detail fp-focusable" tabindex="0" data-fp-action="open-post-detail" data-post-id="${safePostId}" title="點擊展開完整雙語原文、關聯飯店與深度解析">🔎 詳情</button>`;

      return `
        <article class="fp-post-card" data-post-id="${safePostId}">
          <div class="fp-post-header">
            ${avatarHtml}
            <div class="fp-author-meta">
              <div class="fp-author-top-line">
                <span class="fp-author-name" title="${escapeHtml(p.author.name)}">${escapeHtml(p.author.name)}</span>
                <span class="fp-post-time" title="台灣時間 ${escapeHtml(formatTaiwanDateTime(p.timestampMs))}">${escapeHtml(formatRelativeTime(p.timestampMs))}</span>
              </div>
              <div class="fp-author-badges-row">
                <button type="button" class="fp-platform-badge is-clickable ${p.platformCss}" data-fp-action="filter-platform" data-val="${escapeHtml(platFilterVal)}" title="篩選此來源平台">${p.platformIcon ? p.platformIcon + ' ' : ''}${escapeHtml(p.platformLabel)}</button>
                <button type="button" class="fp-lang-badge is-clickable" data-fp-action="filter-lang" data-val="${escapeHtml(p.langGroup)}" title="篩選此語系旅人">${platHasFlag ? '' : (p.flag + ' ')}${escapeHtml(p.langLabel)}</button>
                <button type="button" class="fp-cat-badge is-clickable ${cm.css}" data-fp-action="filter-category" data-val="${escapeHtml(p.category)}" title="篩選此旅遊主題">${cm.icon} ${escapeHtml(cm.label)}</button>
                ${otaBadgeHtml}
              </div>
            </div>
          </div>

          ${spotsHtml}
          ${photosHtml}

          <div class="fp-post-body">
            ${titleHtml}
            ${zhBlockHtml}
            ${origBlockHtml}
            ${expandBtnHtml}
          </div>

          ${metricsArr.length > 0 ? `<div class="fp-post-metrics">${metricsArr.map((m) => `<span>${escapeHtml(m)}</span>`).join('')}</div>` : ''}

          <div class="fp-post-footer">
            ${detailBtnHtml}
            ${trackBtnHtml}
            ${translateBtnHtml}
            ${bookmarkBtnHtml}
            ${copyBtnHtml}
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
        // 同步更新總覽與北/食/宿子分頁中所有對應貼文卡，確保任何子分頁點擊皆立即顯示譯文不卡頓
        this._renderFeed();
        if (this.activeSubView === 'north' || this.activeSubView === 'food' || this.activeSubView === 'stay') {
          this._renderActiveSubView();
        }
        document.querySelectorAll(`.fp-post-card[data-post-id="${CSS.escape ? CSS.escape(postId) : postId}"]`).forEach((card) => {
          const slot = card.querySelector('.fp-post-zh-slot');
          if (slot) {
            slot.outerHTML = `<div class="fp-text-zh-box"><div class="fp-text-label"><span>🇹🇼 繁體中文（台灣）翻譯</span></div><div class="fp-text-zh-content">${escapeHtml(zh)}</div></div>`;
          }
          const tBtn = card.querySelector('[data-fp-action="translate-post"]');
          if (tBtn) tBtn.remove();
        });
      } else {
        if (btnEl) {
          btnEl.disabled = false;
          btnEl.textContent = '✨ 重試翻譯';
        }
        showToastMsg('即時翻譯服務暫時忙碌，請稍後再試或於「進階串接」設定 DeepL 金鑰', 'warning');
      }
    }

    async _translateInlineTarget(targetId, rawText, srcLang, btnEl, postId) {
      const box = targetId ? document.getElementById(targetId) : null;
      if (!box || !rawText) return;
      if (btnEl) {
        btnEl.disabled = true;
        btnEl.textContent = '⏳ 翻譯中...';
      }
      const zh = await translateText(rawText, srcLang);
      if (zh) {
        if (postId) {
          const post = this.postsById.get(postId);
          if (post) {
            post.textZh = zh;
            this._renderFeed();
            if (this.activeSubView === 'north' || this.activeSubView === 'food' || this.activeSubView === 'stay') {
              this._renderActiveSubView();
            }
          }
          box.style.color = '';
          box.textContent = zh;
          const card = box.closest('.fp-detail-card');
          if (card) card.classList.add('is-zh');
        } else {
          box.innerHTML = `<div class="fp-text-zh-box" style="margin-top:8px;"><div class="fp-text-label"><span>🇹🇼 繁體中文（台灣）翻譯</span></div><div>${escapeHtml(zh)}</div></div>`;
        }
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
      const token = ++this._activeAuthorModalToken;
      const titleEl = document.getElementById('fpAuthorModalTitle');
      const subEl = document.getElementById('fpAuthorModalSubtitle');
      const bodyEl = document.getElementById('fpAuthorModalBody');
      if (!bodyEl) return;

      if (titleEl) titleEl.textContent = `🌍 ${author.name || '國際旅人'} 的全球旅行動向 (World Footprint)`;
      if (subEl) subEl.textContent = `${seedPost ? seedPost.platformIcon + ' ' + seedPost.platformLabel : ''} ${author.handle ? '@' + author.handle.replace(/^@/, '') : ''} ‧ 正在即時解析公開動態與全球城市座標...`;

      bodyEl.innerHTML = `
        <div class="fp-honest-note">⏳ 正在從公開社群抓取該旅人近期貼文並以球面大圓演算法推論「來台前 ➔ 台灣境內 ➔ 離台後」全球航跡，請稍候...</div>
        <div class="fp-skeleton-card fp-loading-box" style="height:260px;display:flex;align-items:center;justify-content:center;color:var(--text-muted);font-weight:700;font-size:0.86rem;">🌐 正在繪製跨國大圓航跡地圖與時間軸...</div>
      `;
      this._openModal('fpAuthorModal');

      const data = await fetchAuthorFootprint(author, seedPost);
      if (token !== this._activeAuthorModalToken) return;
      const modalEl = document.getElementById('fpAuthorModal');
      if (!modalEl || !modalEl.classList.contains('active')) return;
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
            <div style="font-weight:800;font-size:0.95rem;">${escapeHtml(a.name || '國際旅人')} ${sanitizeHttpUrl(a.profileUrl) ? `<a href="${escapeHtml(sanitizeHttpUrl(a.profileUrl))}" target="_blank" rel="noopener noreferrer" style="color:var(--fp-accent);font-size:0.78rem;margin-left:6px;">↗ 原始個人頁面</a>` : ''}</div>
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
            <div class="fp-phase-count is-before">${data.phaseCounts.before} 站</div>
          </div>
          <div class="fp-phase-card phase-taiwan">
            <div class="fp-phase-title">🟠 台灣境內足跡</div>
            <div class="fp-phase-count is-taiwan">${data.phaseCounts.taiwan} 站</div>
          </div>
          <div class="fp-phase-card phase-after">
            <div class="fp-phase-title">🟢 離台後去向</div>
            <div class="fp-phase-count is-after">${data.phaseCounts.after} 站</div>
          </div>
        </div>

        <div class="fp-author-split">
          <div class="fp-author-map-box">
            <div id="fpAuthorLeafletMap" class="fp-leaflet-map" aria-label="旅人全球大圓航跡地圖"></div>
            <div class="fp-map-legend">
              <span class="fp-legend-item"><span class="fp-legend-line" style="border-top-color:#38bdf8;"></span>來台前</span>
              <span class="fp-legend-item"><span class="fp-legend-line" style="border-top-color:#fb923c;border-top-style:solid;"></span>台灣境內</span>
              <span class="fp-legend-item"><span class="fp-legend-line" style="border-top-color:#34d399;border-top-style:dotted;"></span>離台後</span>
            </div>
          </div>

          <div class="fp-author-timeline-col">
            <div class="fp-author-subtabs">
              <button type="button" id="fpAuthorTabTimeline" class="fp-pill active fp-focusable" tabindex="0" data-fp-action="author-subtab" data-tab="timeline">🧭 三階段航跡時間軸 (${data.stops.length})</button>
              <button type="button" id="fpAuthorTabAll" class="fp-pill fp-focusable" tabindex="0" data-fp-action="author-subtab" data-tab="all">📝 完整近期公開貼文 (${data.allPosts.length})</button>
            </div>

            <div id="fpAuthorTimelineContainer" class="fp-timeline-list"></div>
          </div>
        </div>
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
          worldCopyJump: true,
          scrollWheelZoom: false
        });
        this.authorMap.on('focus click', () => { try { this.authorMap.scrollWheelZoom.enable(); } catch (_) {} });
        this.authorMap.on('mouseout', () => { try { this.authorMap.scrollWheelZoom.disable(); } catch (_) {} });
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
                ${sanitizeHttpUrl(st.url) ? `<a class="fp-btn fp-btn-sm fp-focusable" tabindex="0" href="${escapeHtml(sanitizeHttpUrl(st.url))}" target="_blank" rel="noopener noreferrer">↗ 原貼文</a>` : ''}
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
            <div class="fp-info-tile-label">💱 旅人新台幣即時匯率速查</div>
            <div class="fp-info-tile-val" style="font-size:0.8rem;">${fxHtml}</div>
          </div>
          <div class="fp-info-tile">
            <div class="fp-info-tile-label">🔥 即時社群活躍度</div>
            <div class="fp-info-tile-val">${escapeHtml(st.heatLabel)}（${st.postCount} 則動態 ‧ ${st.photoCount} 張實拍）</div>
            <div style="margin-top:6px;">
              <button type="button" class="fp-btn fp-btn-sm fp-btn-warm fp-focusable" tabindex="0" data-fp-action="filter-by-spot" data-spot-id="${escapeHtml(spot.id)}">
                🔍 只看此景點動態牆
              </button>
            </div>
          </div>
        </div>

        ${(() => {
          const langEntries = Object.entries(st.langCounts || {}).filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1]);
          if (langEntries.length === 0) return '';
          const totalL = Math.max(1, langEntries.reduce((acc, [, c]) => acc + c, 0));
          return `
            <div class="fp-section-card">
              <div class="fp-section-card-head">
                <div class="fp-section-card-title">🌏 此景點即時外籍客源語系結構（共 ${totalL} 則提及）</div>
                <span class="fp-panel-sub">依本輪公開貼文與遊記語系分佈實測統計</span>
              </div>
              <div class="fp-spot-lang-chips">
                ${langEntries.map(([grp, cnt]) => {
                  const pct = Math.round((cnt / totalL) * 100);
                  return `<span class="fp-zone-tag">${this._groupFlag(grp)} ${escapeHtml(this._groupLabel(grp))} <strong>${pct}%</strong> (${cnt})</span>`;
                }).join('')}
              </div>
              <div class="fp-stacked-bar" style="margin-top:8px;">
                ${langEntries.map(([grp, cnt]) => {
                  const pct = Math.max(4, Math.round((cnt / totalL) * 100));
                  return `<span class="fp-stack-seg fp-stack-${escapeHtml(grp)}" style="width:${pct}%;" title="${escapeHtml(this._groupLabel(grp))} ${pct}%"></span>`;
                }).join('')}
              </div>
            </div>
          `;
        })()}

        <div class="fp-section-card">
          <div class="fp-section-card-head">
            <div class="fp-section-card-title">📹 站內 4K 即時實況鏡頭（點擊直接開啟現場畫面）</div>
            <span class="fp-panel-sub">自動比對站內鏡頭庫 15km 內實況</span>
          </div>
          ${matchedCams.length > 0 ? `
            <div class="fp-cam-grid">
              ${matchedCams.map(({ cam, distKm }) => `
                <button type="button" class="fp-cam-btn fp-focusable" tabindex="0" data-fp-action="open-cam" data-cam-id="${escapeHtml(cam.id)}">
                  <div class="fp-cam-info">
                    <div class="fp-cam-name">📹 ${escapeHtml(cam.name)}</div>
                    <div class="fp-cam-dist">${distKm !== null ? `距景點約 ${distKm.toFixed(1)} 公里` : escapeHtml(cam.district || spot.city)}</div>
                  </div>
                  <span class="fp-cam-cta">開啟實況 ↗</span>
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
      const fxItems = this.intel && this.intel.deepTaiwan && this.intel.deepTaiwan.liveFx && Array.isArray(this.intel.deepTaiwan.liveFx.items)
        ? this.intel.deepTaiwan.liveFx.items
        : [];
      if (fxItems.length > 0) {
        const pick = ['JPY', 'KRW', 'USD', 'THB']
          .map((c) => fxItems.find((x) => x.code === c))
          .filter(Boolean);
        if (pick.length > 0) {
          return `<span class="fp-tabular">NT$100 ≈ ${pick.map((x) => {
            const v100 = Number(x.per100Twd ?? (Number(x.per1Twd || 0) * 100));
            return `${escapeHtml(x.flag || '')} ${escapeHtml(x.symbol || '')}${Number.isFinite(v100) ? v100.toLocaleString() : '--'}`;
          }).join(' ‧ ')}</span>`;
        }
      }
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
      return '<span style="color:var(--text-muted);font-weight:600;">即時匯率同步中，請點「🧭 在台深度情報」查看 9 國完整換算</span>';
    }

    async _hydrateSpotAsyncPanels(spot) {
      const token = ++this._activeSpotModalToken;
      const byok = loadByokKeys();
      const [weatherRes, wikiRes, googleRes] = await Promise.allSettled([
        fetchSpotWeather(spot),
        fetchSpotWikimediaAndGuide(spot),
        fetchSpotGoogleReviews(spot, byok.googlePlacesKey)
      ]);
      if (token !== this._activeSpotModalToken) return;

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
            <div class="fp-naver-grid">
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

    _refreshByokStatusPills(keys) {
      const modal = document.getElementById('fpByokModal');
      if (!modal) return;
      const pills = modal.querySelectorAll('.fp-form-label .fp-status-pill');
      const flags = [
        Boolean(keys.googlePlacesKey),
        Boolean(keys.deeplKey),
        Boolean(keys.naverClientId && keys.naverClientSecret)
      ];
      pills.forEach((pill, i) => {
        if (i >= flags.length) return;
        pill.className = `fp-status-pill ${flags[i] ? 'is-on' : 'is-off'}`;
        pill.textContent = flags[i] ? '● 已啟用' : '○ 未設定';
      });
    }

    _handleSaveByok() {
      const keys = {
        googlePlacesKey: document.getElementById('fpKeyGooglePlaces')?.value || '',
        deeplKey: document.getElementById('fpKeyDeepl')?.value || '',
        naverClientId: document.getElementById('fpKeyNaverId')?.value || '',
        naverClientSecret: document.getElementById('fpKeyNaverSecret')?.value || ''
      };
      saveByokKeys(keys);
      this._refreshByokStatusPills(keys);
      this._renderOverviewTopCards();
      showToastMsg('已安全儲存進階 API 金鑰至本機瀏覽器', 'success');
    }

    _handleClearByok() {
      const emptyKeys = { googlePlacesKey: '', deeplKey: '', naverClientId: '', naverClientSecret: '' };
      saveByokKeys(emptyKeys);
      ['fpKeyGooglePlaces', 'fpKeyDeepl', 'fpKeyNaverId', 'fpKeyNaverSecret'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      this._refreshByokStatusPills(emptyKeys);
      this._renderOverviewTopCards();
      showToastMsg('已清除全部本機儲存的 API 金鑰', 'info');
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

    /* ==========================================================================
     * 十六A、全物件「點擊看最細節」深度情報彈窗系統 (#fpDetailModal)
     * 支援：貼文全文解析 / TOP 24 飯店優缺點＆六大訂房網 / 住宿熱區 / 32 名店攻略 / 國際航班通關推演 / 跨國論壇即時明細
     * ========================================================================== */
    _setDetailModal(title, subtitle, bodyHtml, historyOpts) {
      const modalEl = document.getElementById('fpDetailModal');
      const isAlreadyOpen = Boolean(modalEl && modalEl.classList.contains('active'));
      const skipPush = Boolean(historyOpts && historyOpts.skipPush);
      if (isAlreadyOpen && !skipPush && this._currentDetailEntry) {
        this._detailHistory.push(this._currentDetailEntry);
        if (this._detailHistory.length > 15) this._detailHistory.shift();
      } else if (!isAlreadyOpen) {
        this._detailHistory = [];
      }
      this._currentDetailEntry = { title, subtitle, bodyHtml };

      const hasBack = this._detailHistory.length > 0;
      const topBackBar = hasBack
        ? `<div class="fp-detail-nav-bar">
            <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="detail-back">← 返回上一層（${this._detailHistory.length}）</button>
            <span class="fp-detail-nav-hint">支援跨物件連續探索</span>
          </div>`
        : '';
      const bottomBar = `
        <div class="fp-detail-bottom-bar">
          ${hasBack ? `<button type="button" class="fp-btn fp-focusable" tabindex="0" data-fp-action="detail-back">← 返回上一層</button>` : ''}
          <button type="button" class="fp-btn fp-btn-primary fp-focusable" tabindex="0" data-fp-close-modal="fpDetailModal">✕ 關閉詳情</button>
        </div>
      `;

      const tEl = document.getElementById('fpDetailModalTitle');
      const sEl = document.getElementById('fpDetailModalSubtitle');
      const bEl = document.getElementById('fpDetailModalBody');
      if (tEl) tEl.textContent = String(title || '🔎 深度情報解析');
      if (sEl) sEl.textContent = String(subtitle || '');
      if (bEl) {
        bEl.innerHTML = `${topBackBar}${bodyHtml}${bottomBar}`;
        bEl.scrollTop = 0;
      }
      this._openModal('fpDetailModal');
    }

    _popDetailHistory() {
      if (!Array.isArray(this._detailHistory) || this._detailHistory.length === 0) {
        this._closeModal('fpDetailModal');
        return;
      }
      const prev = this._detailHistory.pop();
      if (prev) {
        this._setDetailModal(prev.title, prev.subtitle, prev.bodyHtml, { skipPush: true });
      }
    }

    openPostDetailModal(postId) {
      const p = this.postsById.get(postId);
      if (!p) {
        showToastMsg('找不到該則貼文資料，請重新整理後再試', 'warning');
        return;
      }
      const cm = CATEGORY_META[p.category] || CATEGORY_META.general;
      const safePostUrl = sanitizeHttpUrl(p.url);
      const safeProfileUrl = sanitizeHttpUrl(p.author?.profileUrl);
      const isSaved = this.bookmarks.has(p.id);

      // 自動比對貼文中提及的名店與飯店，提供跨物件一鍵跳轉
      const hayLow = `${p.title || ''} ${p.text || ''} ${p.textZh || ''}`.toLowerCase();
      const matchedHotels = (this.intel?.hotelShowcase || []).filter((h) =>
        (h.keywords || []).some((kw) => kw && hayLow.includes(String(kw).toLowerCase()))
      ).slice(0, 3);
      const matchedShops = (this.intel?.favoriteShops || []).filter((s) =>
        (s.keywords || []).some((kw) => kw && hayLow.includes(String(kw).toLowerCase()))
      ).slice(0, 3);

      // 找出同景點或同語系最新 3 則關聯動態
      const spotIdSet = new Set((p.spots || []).map((s) => s.id));
      const relatedPosts = this.posts
        .filter((other) => other.id !== p.id && (
          (spotIdSet.size > 0 && other.spots.some((s) => spotIdSet.has(s.id))) ||
          (p.category !== 'general' && other.category === p.category && other.langGroup === p.langGroup)
        ))
        .slice(0, 3);

      const photosHtml = p.images.length > 0
        ? `<div class="fp-detail-photos">
            ${p.images.map((im, idx) => `
              <button type="button" class="fp-detail-photo-btn fp-focusable" tabindex="0" data-fp-action="open-photo" data-post-id="${escapeHtml(p.id)}" data-photo-idx="${idx}">
                <img src="${escapeHtml(resolveImageUrl(im.url || im.thumb, false))}" alt="${escapeHtml(im.alt || p.author.name)}" referrerpolicy="no-referrer" loading="lazy" />
              </button>
            `).join('')}
          </div>`
        : '';

      const html = `
        <div class="fp-detail-stack">
          <div class="fp-detail-badges">
            <span class="fp-platform-badge ${p.platformCss}">${p.platformIcon ? p.platformIcon + ' ' : ''}${escapeHtml(p.platformLabel)}</span>
            <span class="fp-lang-badge">${escapeHtml(p.flag)} ${escapeHtml(p.langLabel)}</span>
            <span class="fp-cat-badge ${cm.css}">${cm.icon} ${escapeHtml(cm.label)}</span>
            ${p.otaPlatform ? `<span class="fp-ota-pill">🏨 ${escapeHtml(p.otaPlatform)}</span>` : ''}
            <span class="fp-detail-time">🕒 台灣時間 ${escapeHtml(formatTaiwanDateTime(p.timestampMs))}（${escapeHtml(formatRelativeTime(p.timestampMs))}）</span>
          </div>

          <div class="fp-detail-meta-bar">
            <div>
              <strong>👤 作者／媒體：</strong>${escapeHtml(p.author?.name || '國際旅人')}
              ${p.author?.handle && p.author.handle !== p.author.name ? `<span style="color:var(--text-muted);margin-left:6px;">${escapeHtml(p.author.handle)}</span>` : ''}
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;font-size:0.78rem;color:var(--text-secondary);">
              ${p.metrics.likes > 0 ? `<span>❤️ ${p.metrics.likes} 讚</span>` : ''}
              ${p.metrics.reposts > 0 ? `<span>🔁 ${p.metrics.reposts} 轉推</span>` : ''}
              ${p.metrics.replies > 0 ? `<span>💬 ${p.metrics.replies} 回覆</span>` : ''}
              <span>📍 偵測區域：${escapeHtml(p.region === 'north' ? '北部' : (p.region === 'central' ? '中部' : (p.region === 'south' ? '南部' : (p.region === 'east' ? '東部' : '全台'))))}</span>
            </div>
          </div>

          ${photosHtml}

          ${p.textZh ? `
            <div class="fp-detail-card is-zh">
              <div class="fp-detail-card-head">🇹🇼 繁體中文（台灣）完整翻譯</div>
              <div class="fp-detail-fulltext">${escapeHtml(p.textZh)}</div>
            </div>
          ` : `
            <div class="fp-detail-card" id="fpDetailZhBox">
              <div class="fp-detail-card-head" style="display:flex;justify-content:space-between;align-items:center;">
                <span>🇹🇼 繁體中文翻譯</span>
                <button type="button" class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0"
                  data-fp-action="translate-inline" data-post-id="${escapeHtml(p.id)}" data-target-id="fpDetailZhResult" data-src-lang="${escapeHtml(p.lang || 'auto')}" data-raw-text="${escapeHtml(p.text || p.title || '')}">✨ 立即即時翻譯</button>
              </div>
              <div id="fpDetailZhResult" class="fp-detail-fulltext" style="color:var(--text-muted);">尚未預先翻譯，點擊上方按鈕即可即時轉為繁體中文（台灣）。</div>
            </div>
          `}

          <div class="fp-detail-card">
            <div class="fp-detail-card-head">📝 原始外文／原文完整內容</div>
            ${p.title ? `<div style="font-weight:800;font-size:0.95rem;margin-bottom:6px;">${escapeHtml(p.title)}</div>` : ''}
            <div class="fp-detail-fulltext">${escapeHtml(p.text || p.title || '(僅實拍圖片貼文)')}</div>
          </div>

          ${(p.spots.length > 0 || matchedHotels.length > 0 || matchedShops.length > 0) ? `
            <div class="fp-detail-card">
              <div class="fp-detail-card-head">🔗 貼文偵測台灣地標、飯店與名店（點擊展開深度情報）</div>
              <div class="fp-detail-chips">
                ${p.spots.map((sp) => `<button type="button" class="fp-spot-chip fp-focusable" tabindex="0" data-fp-action="open-spot" data-spot-id="${escapeHtml(sp.id)}">📍 景點：${escapeHtml(sp.name)}</button>`).join('')}
                ${matchedHotels.map((h) => `<button type="button" class="fp-zone-link is-detail-btn fp-focusable" tabindex="0" data-fp-action="open-hotel-detail" data-hotel-id="${escapeHtml(h.id)}">🏨 飯店：${escapeHtml(h.name)}</button>`).join('')}
                ${matchedShops.map((s) => `<button type="button" class="fp-zone-link is-detail-btn fp-focusable" tabindex="0" data-fp-action="open-shop-detail" data-shop-id="${escapeHtml(s.id)}">☕ 名店：${escapeHtml(s.name.split('（')[0])}</button>`).join('')}
              </div>
            </div>
          ` : ''}

          <div class="fp-detail-actions">
            ${p.author?.trackable ? `<button type="button" class="fp-btn fp-btn-sm fp-btn-footprint fp-focusable" tabindex="0" data-fp-action="open-author" data-post-id="${escapeHtml(p.id)}">🌍 追蹤作者世界動向</button>` : ''}
            <button type="button" class="fp-btn fp-btn-sm fp-btn-bookmark ${isSaved ? 'is-bookmarked' : ''} fp-focusable" tabindex="0" data-fp-action="toggle-bookmark" data-post-id="${escapeHtml(p.id)}">${isSaved ? '⭐ 已收藏' : '☆ 收藏貼文'}</button>
            <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="copy-post-summary" data-post-id="${escapeHtml(p.id)}">📋 複製雙語摘要</button>
            ${safeProfileUrl ? `<a class="fp-btn fp-btn-sm fp-focusable" tabindex="0" href="${escapeHtml(safeProfileUrl)}" target="_blank" rel="noopener noreferrer">👤 作者頁面</a>` : ''}
            ${safePostUrl ? `<a class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" href="${escapeHtml(safePostUrl)}" target="_blank" rel="noopener noreferrer">↗ 前往原始來源文章</a>` : ''}
          </div>

          ${relatedPosts.length > 0 ? `
            <div class="fp-detail-card">
              <div class="fp-detail-card-head">📚 同地標／同主題最新延伸動態（點擊切換檢視）</div>
              <div class="fp-detail-rel-list">
                ${relatedPosts.map((rp) => `
                  <button type="button" class="fp-detail-rel-item fp-focusable" tabindex="0" data-fp-action="open-post-detail" data-post-id="${escapeHtml(rp.id)}">
                    <span>${escapeHtml(rp.flag)} <strong>${escapeHtml(rp.author?.name || '')}</strong> ‧ ${escapeHtml(formatRelativeTime(rp.timestampMs))}</span>
                    <div class="fp-detail-rel-txt">${escapeHtml((rp.textZh || rp.title || rp.text || '').slice(0, 95))}</div>
                  </button>
                `).join('')}
              </div>
            </div>
          ` : ''}
        </div>
      `;

      this._setDetailModal(
        `🔎 ${p.title ? p.title.slice(0, 48) : `${p.author?.name || '國際旅人'} 台灣即時動態`}`,
        `${p.platformLabel} ‧ ${p.flag} ${p.langLabel} ‧ ${formatTaiwanDateTime(p.timestampMs)}`,
        html
      );
    }

    openHotelDetailModal(hotelId) {
      const h = (this.intel?.hotelShowcase || []).find((x) => x.id === hotelId);
      if (!h) {
        showToastMsg('找不到該飯店資料', 'warning');
        return;
      }
      const ota = h.otaLinks || {};
      const cleanName = String(h.name || '').replace(/（.*?）/g, '').trim();
      const safeAgoda = sanitizeHttpUrl(ota.agoda || `https://www.google.com/search?q=${encodeURIComponent('site:agoda.com/zh-tw ' + (h.enName || cleanName))}`);
      const safeEz = sanitizeHttpUrl(ota.eztravel || `https://www.google.com/search?q=${encodeURIComponent('site:hotel.eztravel.com.tw ' + cleanName)}`);
      const safeBk = sanitizeHttpUrl(ota.booking || `https://www.booking.com/searchresults.zh-tw.html?ss=${encodeURIComponent(h.enName || cleanName)}`);
      const safeTrip = sanitizeHttpUrl(ota.trip || `https://tw.trip.com/hotels/list?keyword=${encodeURIComponent(cleanName + ' ' + h.city)}`);
      const safeRakuten = sanitizeHttpUrl(ota.rakuten || `https://www.google.com/search?q=${encodeURIComponent('site:travel.rakuten.co.jp ' + cleanName)}`);
      const safeGm = sanitizeHttpUrl(ota.googleMaps || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(cleanName + ' ' + h.city)}`);

      const zone = (this.intel?.stayZones || []).find((z) => z.id === h.zoneId);
      const matchedPosts = (h.matchedPostIds || []).map((pid) => this.postsById.get(pid)).filter(Boolean);
      const zoneFallbackPosts = matchedPosts.length > 0
        ? matchedPosts
        : this.posts.filter((p) => p.category === 'stay' && (p.region === h.region || `${p.title} ${p.text}`.includes(h.city.replace('市', '')))).slice(0, 4);

      const nearbyShops = (this.intel?.favoriteShops || []).filter((s) => s.city === h.city).slice(0, 4);

      const html = `
        <div class="fp-detail-stack">
          <div class="fp-detail-badges">
            <span class="fp-zone-tag is-stay">${escapeHtml(h.tierLabel || '精選旅宿')}</span>
            <span class="fp-heat-badge is-warm">${(h.flags || []).join(' ')} 主力客群</span>
            <span class="fp-detail-rating">⭐ ${escapeHtml(h.ratingBenchmark || '國際高評分')}</span>
            <span class="fp-detail-price">💰 ${escapeHtml(h.priceRangeTwd || '')}</span>
          </div>

          <div class="fp-detail-card">
            <div class="fp-detail-card-head">📍 位置、捷運與機場聯外實戰資訊</div>
            <div class="fp-detail-kv-list">
              <div><strong>飯店地址：</strong>${escapeHtml(h.city)} ${escapeHtml(h.address)}</div>
              <div><strong>最近軌道：</strong>🚇 ${escapeHtml(h.station)}</div>
              <div><strong>機場接駁：</strong>✈️ ${escapeHtml(h.airportRoute)}</div>
              <div><strong>外客熱評：</strong>${escapeHtml(h.whyForeignersLove)}</div>
            </div>
          </div>

          <div class="fp-detail-two-col">
            <div class="fp-detail-card is-pro">
              <div class="fp-detail-card-head">✅ 各國住客最常狂讚亮點</div>
              <ul class="fp-detail-ul">
                ${(h.praisePoints || []).map((pt) => `<li>${escapeHtml(pt)}</li>`).join('')}
              </ul>
            </div>
            <div class="fp-detail-card is-con">
              <div class="fp-detail-card-head">⚠️ 挑剔住客實測提醒（訂房避雷）</div>
              <ul class="fp-detail-ul">
                ${(h.watchoutPoints || []).map((pt) => `<li>${escapeHtml(pt)}</li>`).join('')}
              </ul>
            </div>
          </div>

          ${h.roomTips ? `
            <div class="fp-detail-card is-tip">
              <div class="fp-detail-card-head">🔑 內行選房與訂房秘訣</div>
              <div style="font-size:0.84rem;line-height:1.6;">${escapeHtml(h.roomTips)}</div>
            </div>
          ` : ''}

          <div class="fp-detail-card">
            <div class="fp-detail-card-head">🛎️ 六大住宿訂房與真實評論網一鍵直連（查最新外籍評論 ＆ 即時房價）</div>
            <div class="fp-ota-btn-grid">
              <a class="fp-ota-btn is-agoda" href="${escapeHtml(safeAgoda)}" target="_blank" rel="noopener noreferrer">🛎️ Agoda 最新評論／房價 ↗</a>
              <a class="fp-ota-btn is-eztravel" href="${escapeHtml(safeEz)}" target="_blank" rel="noopener noreferrer">✈️ 易遊網 ezTravel 查房 ↗</a>
              <a class="fp-ota-btn is-booking" href="${escapeHtml(safeBk)}" target="_blank" rel="noopener noreferrer">🛏️ Booking.com 住客評分 ↗</a>
              <a class="fp-ota-btn is-trip" href="${escapeHtml(safeTrip)}" target="_blank" rel="noopener noreferrer">🧳 Trip.com 台灣館評價 ↗</a>
              <a class="fp-ota-btn is-rakuten" href="${escapeHtml(safeRakuten)}" target="_blank" rel="noopener noreferrer">🏮 樂天旅遊日客口碑 ↗</a>
              <a class="fp-ota-btn is-google" href="${escapeHtml(safeGm)}" target="_blank" rel="noopener noreferrer">🗺️ Google 最新實拍評論 ↗</a>
            </div>
          </div>

          ${nearbyShops.length > 0 ? `
            <div class="fp-detail-card">
              <div class="fp-detail-card-head">☕ 同城市外國人最愛咖啡廳與特色名店（點擊看攻略）</div>
              <div class="fp-detail-chips">
                ${nearbyShops.map((s) => `<button type="button" class="fp-zone-link is-detail-btn fp-focusable" tabindex="0" data-fp-action="open-shop-detail" data-shop-id="${escapeHtml(s.id)}">${escapeHtml(s.name.split('（')[0])} ‧ ${escapeHtml(s.priceHint || '')}</button>`).join('')}
                ${zone && zone.spotId ? `<button type="button" class="fp-spot-chip fp-focusable" tabindex="0" data-fp-action="open-spot" data-spot-id="${escapeHtml(zone.spotId)}">📍 看本區核心景點</button>` : ''}
              </div>
            </div>
          ` : ''}

          ${zoneFallbackPosts.length > 0 ? `
            <div class="fp-detail-card">
              <div class="fp-detail-card-head">💬 ${matchedPosts.length > 0 ? `本輪即時社群點名此飯店（${matchedPosts.length} 則）` : `近期同區外籍住宿實評動態（${zoneFallbackPosts.length} 則）`}</div>
              <div class="fp-detail-rel-list">
                ${zoneFallbackPosts.map((rp) => `
                  <button type="button" class="fp-detail-rel-item fp-focusable" tabindex="0" data-fp-action="open-post-detail" data-post-id="${escapeHtml(rp.id)}">
                    <span>${escapeHtml(rp.flag)} <strong>${escapeHtml(rp.platformLabel)}</strong> ‧ ${escapeHtml(formatRelativeTime(rp.timestampMs))}</span>
                    <div class="fp-detail-rel-txt">${escapeHtml((rp.textZh || rp.title || rp.text || '').slice(0, 100))}</div>
                  </button>
                `).join('')}
              </div>
            </div>
          ` : ''}
        </div>
      `;

      this._setDetailModal(
        `🏨 ${h.name}`,
        `${h.enName} ‧ ${h.city} ${h.address}`,
        html
      );
    }

    openStayZoneDetailModal(zoneId) {
      const z = (this.intel?.stayZones || []).find((x) => x.id === zoneId);
      if (!z) return;
      const zoneHotels = (this.intel?.hotelShowcase || []).filter((h) => h.zoneId === zoneId);
      const zoneKw = z.name.split('／')[0];
      const safeAg = sanitizeHttpUrl(`https://www.google.com/search?q=${encodeURIComponent('site:agoda.com/zh-tw ' + (z.bookingQuery || zoneKw))}`);
      const safeEz = sanitizeHttpUrl(`https://www.google.com/search?q=${encodeURIComponent('site:hotel.eztravel.com.tw ' + zoneKw + ' ' + z.city)}`);
      const safeBk = sanitizeHttpUrl(`https://www.booking.com/searchresults.zh-tw.html?ss=${encodeURIComponent(z.bookingQuery || z.name)}`);
      const safeTrip = sanitizeHttpUrl(`https://tw.trip.com/hotels/list?keyword=${encodeURIComponent(zoneKw + ' ' + z.city)}`);

      const html = `
        <div class="fp-detail-stack">
          <div class="fp-detail-badges">
            <span class="fp-heat-badge is-warm">${(z.flags || []).join(' ')} 主力客源</span>
            <span class="fp-detail-price">💰 ${escapeHtml(z.priceTier || '')}</span>
            <span class="fp-zone-tag is-stay">✈️ ${escapeHtml(z.airportTime || '')}</span>
          </div>
          <div class="fp-detail-card">
            <div class="fp-detail-card-head">🚇 商圈定位與交通樞紐</div>
            <div class="fp-detail-kv-list">
              <div><strong>核心車站：</strong>${escapeHtml(z.station || '')}</div>
              <div><strong>選區特色：</strong>${(z.highlights || []).map((h) => escapeHtml(h)).join(' ‧ ')}</div>
            </div>
          </div>
          ${zoneHotels.length > 0 ? `
            <div class="fp-detail-card">
              <div class="fp-detail-card-head">🏆 本區外國人指名必住飯店（共 ${zoneHotels.length} 間 ‧ 點擊看優缺點與訂房網）</div>
              <div class="fp-detail-rel-list">
                ${zoneHotels.map((h) => `
                  <button type="button" class="fp-detail-rel-item fp-focusable" tabindex="0" data-fp-action="open-hotel-detail" data-hotel-id="${escapeHtml(h.id)}">
                    <span><strong>🏨 ${escapeHtml(h.name)}</strong> (${escapeHtml(h.tierLabel)}) ‧ ${(h.flags || []).join(' ')}</span>
                    <div class="fp-detail-rel-txt">${escapeHtml(h.priceRangeTwd)} ‧ ${escapeHtml(h.ratingBenchmark)} ‧ ${escapeHtml(h.station)}</div>
                  </button>
                `).join('')}
              </div>
            </div>
          ` : ''}
          <div class="fp-detail-card">
            <div class="fp-detail-card-head">🛎️ 立即檢視本區四大訂房網即時空房與評論</div>
            <div class="fp-ota-btn-grid">
              <a class="fp-ota-btn is-agoda" href="${escapeHtml(safeAg)}" target="_blank" rel="noopener noreferrer">🛎️ Agoda 本區評論 ↗</a>
              <a class="fp-ota-btn is-eztravel" href="${escapeHtml(safeEz)}" target="_blank" rel="noopener noreferrer">✈️ 易遊網本區旅宿 ↗</a>
              <a class="fp-ota-btn is-booking" href="${escapeHtml(safeBk)}" target="_blank" rel="noopener noreferrer">🛏️ Booking.com ↗</a>
              <a class="fp-ota-btn is-trip" href="${escapeHtml(safeTrip)}" target="_blank" rel="noopener noreferrer">🧳 Trip.com ↗</a>
            </div>
          </div>
        </div>
      `;
      this._setDetailModal(`🏨 ${z.name}`, `${z.city} ‧ ${z.priceTier}`, html);
    }

    openShopDetailModal(shopId) {
      const s = (this.intel?.favoriteShops || []).find((x) => x.id === shopId);
      if (!s) {
        showToastMsg('找不到該名店資料', 'warning');
        return;
      }
      const gm = sanitizeHttpUrl(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(s.googleQuery || s.name)}`);
      const ig = sanitizeHttpUrl(`https://www.instagram.com/explore/tags/${encodeURIComponent(s.igTag || s.name)}/`);
      const naver = sanitizeHttpUrl(`https://search.naver.com/search.naver?query=${encodeURIComponent(s.naverQuery || s.name)}`);
      const tabelog = sanitizeHttpUrl(`https://www.google.com/search?q=${encodeURIComponent('site:tabelog.com ' + (s.tabelogQuery || s.name))}`);
      const matchedPosts = (s.matchedPostIds || []).map((pid) => this.postsById.get(pid)).filter(Boolean);
      const nearbyHotels = (this.intel?.hotelShowcase || []).filter((h) => h.city === s.city).slice(0, 4);
      const searchKw = (s.keywords && s.keywords[0]) || s.name.split('（')[0];

      const html = `
        <div class="fp-detail-stack">
          <div class="fp-detail-badges">
            <span class="fp-zone-tag is-food">${escapeHtml(s.categoryLabel || '人氣名店')}</span>
            <span class="fp-heat-badge is-warm">${(s.flags || []).join(' ')} 主力朝聖客群</span>
            <span class="fp-detail-price">💰 ${escapeHtml(s.priceHint || '現場計價')}</span>
          </div>

          <div class="fp-detail-card">
            <div class="fp-detail-card-head">📍 店鋪位址與交通攻略</div>
            <div class="fp-detail-kv-list">
              <div><strong>詳細地址：</strong>${escapeHtml(s.city)} ${escapeHtml(s.area)}</div>
              <div><strong>捷運交通：</strong>🚇 ${escapeHtml(s.station)}</div>
              <div><strong>熱門尖峰：</strong>⏰ ${escapeHtml(s.peakHours || '建議避開正餐與週末午後')}</div>
              <div><strong>必點必買：</strong>✨ ${escapeHtml(s.signature)}</div>
            </div>
          </div>

          <div class="fp-detail-card is-pro">
            <div class="fp-detail-card-head">🌏 為什麼各國旅客必訪朝聖？</div>
            <div style="font-size:0.86rem;line-height:1.65;">${escapeHtml(s.whyForeignersLove)}</div>
          </div>

          <div class="fp-detail-card">
            <div class="fp-detail-card-head">🔍 多國實評與地圖直連（查看最新排隊現況與外國人實拍）</div>
            <div class="fp-ota-btn-grid">
              <a class="fp-ota-btn is-google" href="${escapeHtml(gm)}" target="_blank" rel="noopener noreferrer">🗺️ Google 最新評論＆營業狀態 ↗</a>
              <a class="fp-ota-btn is-agoda" href="${escapeHtml(ig)}" target="_blank" rel="noopener noreferrer">📷 Instagram 現場實拍標籤 ↗</a>
              <a class="fp-ota-btn is-booking" href="${escapeHtml(naver)}" target="_blank" rel="noopener noreferrer">🇰🇷 韓國 Naver 實測食記 ↗</a>
              <a class="fp-ota-btn is-rakuten" href="${escapeHtml(tabelog)}" target="_blank" rel="noopener noreferrer">🇯🇵 日本 Tabelog 評分 ↗</a>
            </div>
            <div style="margin-top:10px;">
              <button type="button" class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" data-fp-action="shop-jump-posts" data-kw="${escapeHtml(searchKw)}">🔎 在站內動態牆搜尋「${escapeHtml(searchKw)}」相關貼文 →</button>
            </div>
          </div>

          ${nearbyHotels.length > 0 ? `
            <div class="fp-detail-card">
              <div class="fp-detail-card-head">🏨 同城市推薦下榻飯店（點擊展開住宿詳情）</div>
              <div class="fp-detail-chips">
                ${nearbyHotels.map((h) => `<button type="button" class="fp-zone-link is-detail-btn fp-focusable" tabindex="0" data-fp-action="open-hotel-detail" data-hotel-id="${escapeHtml(h.id)}">🏨 ${escapeHtml(h.name)}</button>`).join('')}
              </div>
            </div>
          ` : ''}

          ${matchedPosts.length > 0 ? `
            <div class="fp-detail-card">
              <div class="fp-detail-card-head">🔥 本輪站內外國人點名貼文（${matchedPosts.length} 則）</div>
              <div class="fp-detail-rel-list">
                ${matchedPosts.map((rp) => `
                  <button type="button" class="fp-detail-rel-item fp-focusable" tabindex="0" data-fp-action="open-post-detail" data-post-id="${escapeHtml(rp.id)}">
                    <span>${escapeHtml(rp.flag)} <strong>${escapeHtml(rp.author?.name || rp.platformLabel)}</strong> ‧ ${escapeHtml(formatRelativeTime(rp.timestampMs))}</span>
                    <div class="fp-detail-rel-txt">${escapeHtml((rp.textZh || rp.title || rp.text || '').slice(0, 100))}</div>
                  </button>
                `).join('')}
              </div>
            </div>
          ` : ''}
        </div>
      `;

      this._setDetailModal(`☕ ${s.name}`, `${s.enName || ''} ‧ ${s.city} ${s.area}`, html);
    }

    openFlightDetailModal(flightNo, dir, twAirport, schedTimeHint) {
      const fl = this.intel?.flights || {};
      const list = dir === 'out' ? (fl.departures || []) : (fl.arrivals || []);
      const matchExact = (arr, checkDir) => arr.find((x) =>
        x.flightNo === flightNo &&
        (!checkDir || x.dir === dir) &&
        (!twAirport || x.twAirport === twAirport) &&
        (!schedTimeHint || x.scheduledTime === schedTimeHint || x.estimatedTime === schedTimeHint)
      );
      const matchLoose = (arr, checkDir) => arr.find((x) =>
        x.flightNo === flightNo && (!checkDir || x.dir === dir) && (!twAirport || x.twAirport === twAirport)
      );
      const tl = this.intel?.nowAndNext?.flightTimeline || [];
      const f = matchExact(list, false) || matchLoose(list, false) || list.find((x) => x.flightNo === flightNo)
        || matchExact(tl, true) || matchLoose(tl, true) || tl.find((x) => x.flightNo === flightNo && x.dir === dir);
      if (!f) {
        showToastMsg(`找不到班機 ${flightNo} 的最新即時資料`, 'warning');
        return;
      }
      const isIn = dir !== 'out';
      const estTime = f.estimatedTime || f.timeStr || '--:--';
      const schedTime = f.scheduledTime || '--:--';
      // 依當下真實台灣時間與班機所屬機場判斷軌道是否停駛（避免跨時段舊快取或跨機場誤判）
      const twNow = new Date(Date.now() + 8 * 3600 * 1000);
      const twMins = twNow.getUTCHours() * 60 + twNow.getUTCMinutes();
      const ap = f.twAirport || 'TPE';
      const isNightClosed = ap === 'TPE'
        ? (twMins < 5 * 60 + 55 || twMins > 23 * 60 + 35)
        : (ap === 'TSA'
            ? (twMins > 35 && twMins < 6 * 60)
            : (ap === 'KHH' ? (twMins > 15 && twMins < 5 * 60 + 55) : (twMins < 6 * 60 || twMins > 23 * 60 + 30)));
      const cCode = f.countryCode || '';
      const mappedCountry = ['US', 'CA', 'GB', 'FR', 'DE', 'AU', 'NZ', 'NL', 'IT', 'AT', 'CH', 'ES', 'CZ', 'TR', 'AE', 'QA'].includes(cCode)
        ? 'US'
        : (['SG', 'MY', 'TH', 'VN', 'PH', 'ID', 'SGMY'].includes(cCode) ? 'SEA' : cCode);
      const recHotels = (this.intel?.hotelShowcase || []).filter((h) => (h.countries || []).includes(mappedCountry)).slice(0, 4);
      const recShops = (this.intel?.favoriteShops || []).filter((s) => (s.countries || []).includes(mappedCountry)).slice(0, 4);
      const remoteIataParen = f.remoteAirport ? `（${escapeHtml(f.remoteAirport)}）` : '';

      const html = `
        <div class="fp-detail-stack">
          <div class="fp-detail-badges">
            <span class="fp-nn-dir ${isIn ? 'is-in' : 'is-out'}">${isIn ? '🛬 國際入境班機' : '🛫 國際出境班機'}</span>
            <span class="fp-flt-status-chip">${escapeHtml(f.status || '監測中')}</span>
            ${this._formatFlightDelayPill(f.delayMin, f.status)}
            ${f.radarLive ? `<span class="fp-flt-src is-radar">📡 ADS-B 雷達鎖定${f.altFt > 0 ? ` ‧ ${f.altFt.toLocaleString()} ft` : ''}</span>` : '<span class="fp-flt-src is-official">📋 機場官方即時班表</span>'}
          </div>

          <div class="fp-detail-card">
            <div class="fp-detail-card-head">✈️ 完整起降時刻與航廈登機門明細</div>
            <div class="fp-detail-kv-list">
              <div><strong>航班編號：</strong>${escapeHtml(f.flag)} ${escapeHtml(f.flightNo)} ‧ ${escapeHtml(f.airline)}${f.aircraft ? `（機型 ${escapeHtml(f.aircraft)}）` : ''}</div>
              <div><strong>航線起迄：</strong>${isIn ? `${escapeHtml(f.city)}${remoteIataParen} ➔ 台灣 ${escapeHtml(ap)}` : `台灣 ${escapeHtml(ap)} ➔ ${escapeHtml(f.city)}${remoteIataParen}`}</div>
              <div><strong>表定 vs 預估：</strong>表定 ${escapeHtml(schedTime)} ／ ${isIn ? '預估／實際落地' : '預估／實際起飛'} <strong style="color:var(--fp-accent);">${escapeHtml(estTime)}</strong></div>
              <div><strong>航廈設施：</strong>${[f.terminal ? `🏢 ${f.terminal}` : '', f.gate ? `🚪 ${f.gate} 登機門` : '', f.baggageCarousel ? `🧳 ${f.baggageCarousel} 號行李轉盤` : '', f.checkInCounter ? `🎫 ${f.checkInCounter} 報到櫃檯` : ''].filter(Boolean).join(' ‧ ') || '依機場現場看板為準'}</div>
            </div>
          </div>

          <div class="fp-detail-card ${isNightClosed ? 'is-tip' : 'is-pro'}">
            <div class="fp-detail-card-head">${isIn ? '🚇 通關領行李 ➔ 進城大眾運輸時間軸推演' : '🚌 離台前赴機場報到與交通動線'}</div>
            <div class="fp-detail-kv-list">
              ${f.mrtWindow ? `<div><strong>軌道／機場動線：</strong>${escapeHtml(f.mrtWindow)}</div>` : ''}
              ${f.taipeiWindow ? `<div><strong>市區抵達區間：</strong>${escapeHtml(f.taipeiWindow)}</div>` : ''}
              ${isNightClosed ? `<div><strong>🌙 深夜停駛即時提醒（${escapeHtml(ap)}）：</strong>目前為夜間軌道收班時段（桃園機捷 23:35–05:55、北捷 00:35–06:00、高捷 00:15–05:55），本班機旅客建議改搭 24H 國光客運 1819（桃園）、排班計程車或預約專車。</div>` : '<div><strong>🚆 即時聯外建議：</strong>目前軌道正常營運中！桃園機場（TPE）直達車 35 分直抵台北車站 A1；松山機場（TSA）文湖線直通市區；小港機場（KHH）紅線 15 分直達三多商圈與美麗島。</div>'}
            </div>
          </div>

          ${recHotels.length > 0 ? `
            <div class="fp-detail-card">
              <div class="fp-detail-card-head">🏨 ${escapeHtml(f.flag)} ${escapeHtml(f.countryName)} 旅客來台最常入住飯店（點擊展開詳情）</div>
              <div class="fp-detail-chips">
                ${recHotels.map((h) => `<button type="button" class="fp-zone-link is-detail-btn fp-focusable" tabindex="0" data-fp-action="open-hotel-detail" data-hotel-id="${escapeHtml(h.id)}">🏨 ${escapeHtml(h.name)}</button>`).join('')}
              </div>
            </div>
          ` : ''}

          ${recShops.length > 0 ? `
            <div class="fp-detail-card">
              <div class="fp-detail-card-head">☕ ${escapeHtml(f.flag)} ${escapeHtml(f.countryName)} 旅客落地最愛去的名店與咖啡廳</div>
              <div class="fp-detail-chips">
                ${recShops.map((s) => `<button type="button" class="fp-zone-link is-detail-btn fp-focusable" tabindex="0" data-fp-action="open-shop-detail" data-shop-id="${escapeHtml(s.id)}">☕ ${escapeHtml(s.name.split('（')[0])}</button>`).join('')}
              </div>
            </div>
          ` : ''}
        </div>
      `;

      this._setDetailModal(
        `✈️ ${f.flag} ${f.flightNo} ${f.airline}`,
        `${isIn ? '入境來台' : '出境離台'} ‧ ${f.city} (${f.countryName}) ‧ ${f.twAirport} ${f.terminal || ''}`,
        html
      );
    }

    openForumDetailModal(countryCode) {
      const dirs = Array.isArray(this.regionalForums) && this.regionalForums.length > 0 ? this.regionalForums : FALLBACK_REGIONAL_FORUMS;
      const cur = dirs.find((d) => d.countryCode === countryCode) || dirs[0];
      if (!cur) return;
      const ccPosts = this.posts.filter((p) => p.platform === 'forum' && p.forumCountry === cur.countryCode);

      const html = `
        <div class="fp-detail-stack">
          <div class="fp-pill-strip" style="margin-bottom:4px;">
            ${dirs.map((d) => {
              const cnt = this.posts.filter((p) => p.platform === 'forum' && p.forumCountry === d.countryCode).length;
              return `<button type="button" class="fp-pill fp-focusable ${d.countryCode === cur.countryCode ? 'active' : ''}" tabindex="0" data-fp-action="open-forum-detail" data-cc="${escapeHtml(d.countryCode)}">${escapeHtml(d.flag)} ${escapeHtml(d.countryName)} (${cnt})</button>`;
            }).join('')}
          </div>

          <div class="fp-detail-card">
            <div class="fp-detail-card-head">🛰️ 即時自動串接資料源（${(cur.liveFeeds || []).length} 組）</div>
            <div class="fp-detail-chips">
              ${(cur.liveFeeds || []).map((lf) => `<span class="fp-zone-tag is-stay">● LIVE ${escapeHtml(lf)}</span>`).join('')}
            </div>
          </div>

          <div class="fp-detail-card">
            <div class="fp-detail-card-head">🌐 當地熱門論壇 ＆ 住宿訂房網直達入口</div>
            <div class="fp-ota-btn-grid">
              ${(cur.explorerLinks || []).map((lk) => {
                const safeU = sanitizeHttpUrl(lk.url);
                return safeU ? `<a class="fp-ota-btn ${lk.live ? 'is-agoda' : 'is-google'}" href="${escapeHtml(safeU)}" target="_blank" rel="noopener noreferrer">${lk.live ? '● ' : '↗ '}${escapeHtml(lk.label)}</a>` : '';
              }).join('')}
            </div>
          </div>

          <div class="fp-detail-card">
            <div class="fp-detail-card-head">📰 本輪即時抓回最新文章（共 ${ccPosts.length} 則 ‧ 點擊展開全文詳情）</div>
            ${ccPosts.length > 0 ? `
              <div class="fp-detail-rel-list">
                ${ccPosts.slice(0, 14).map((rp) => {
                  const lblHasIcon = /^(?:[\u{1F1E6}-\u{1F1FF}]{2}|🏨|✈️|🌐)/u.test(rp.platformLabel || '');
                  return `
                  <button type="button" class="fp-detail-rel-item fp-focusable" tabindex="0" data-fp-action="open-post-detail" data-post-id="${escapeHtml(rp.id)}">
                    <span>${lblHasIcon ? '' : `${escapeHtml(rp.flag)} `}<strong>${escapeHtml(rp.platformLabel)}</strong>${rp.otaPlatform ? ` ‧ 🏨 ${escapeHtml(rp.otaPlatform)}` : ''} ‧ ${escapeHtml(formatRelativeTime(rp.timestampMs))}</span>
                    <div class="fp-detail-rel-txt">${escapeHtml((rp.textZh || rp.title || rp.text || '').slice(0, 110))}</div>
                  </button>
                `;
                }).join('')}
              </div>
            ` : '<div class="fp-honest-note">本輪更新暫無符合此區條件的新貼文，您可直接點擊上方當地論壇與訂房網連結檢視即時討論。</div>'}
          </div>
        </div>
      `;

      this._setDetailModal(
        `💬 ${cur.flag} ${cur.countryName} 論壇＆旅遊網即時明細`,
        `共串接 ${dirs.length} 大國際論壇／住宿訂房板塊 ‧ 點擊上方膠囊可快速切換國家`,
        html
      );
    }

    /* ==========================================================================
     * 十六B、六大子分頁全維度渲染引擎 (總覽情報卡 / 北部專區 / 航班 / 飲食 / 住宿 / 搜尋需求)
     * ========================================================================== */
    _renderSubNavBadges() {
      const setB = (id, txt) => {
        const el = document.getElementById(`fpSubBadge_${id}`);
        if (el) el.textContent = String(txt);
      };
      const intel = this.intel || normalizeIntelPayload(null, this.posts, this.spotStatsMap);
      const fl = intel.flights.summary;
      const shopCnt = Array.isArray(intel.favoriteShops) ? intel.favoriteShops.length : 0;
      const hotelCnt = Array.isArray(intel.hotelShowcase) ? intel.hotelShowcase.length : 0;
      const wikiCnt = intel.searchDemand.wikiTrends.length;

      setB('overview', `${this.posts.length}`);
      setB('north', `${intel.northernHub.stations.length} 站`);
      setB('flights', fl.isLive ? `${fl.arrivalsCount + fl.departuresCount} 班` : '4 機場');
      setB('food', shopCnt > 0 ? `${shopCnt} 名店` : (intel.hasBackendIntel ? '12 區' : '同步中'));
      setB('stay', hotelCnt > 0 ? `${hotelCnt} 飯店` : (intel.hasBackendIntel ? '12 區' : '同步中'));
      setB('demand', wikiCnt > 0 ? `${wikiCnt} 榜` : '8 國');
      const nbCnt = (intel.deepTaiwan && Array.isArray(intel.deepTaiwan.expatNeighborhoods) && intel.deepTaiwan.expatNeighborhoods.length) || 14;
      setB('deep', `${nbCnt} 圈`);
    }

    _formatFlightDelayPill(delayMin, statusText) {
      if (delayMin !== null && delayMin !== undefined && delayMin !== '' && Number.isFinite(Number(delayMin))) {
        const d = Number(delayMin);
        if (d >= 10) return `<span class="fp-flt-delay is-late">延誤 +${d}分</span>`;
        if (d <= -5) return `<span class="fp-flt-delay is-early">提前 ${Math.abs(d)}分</span>`;
        return `<span class="fp-flt-delay is-ontime">準點</span>`;
      }
      if (/延誤|時間更改/.test(statusText || '')) return `<span class="fp-flt-delay is-late">${escapeHtml(statusText)}</span>`;
      if (/準時|準點|已到|抵達|離站|起飛|登機/.test(statusText || '')) return `<span class="fp-flt-delay is-ontime">${escapeHtml(statusText)}</span>`;
      return '';
    }

    _renderOverviewTopCards() {
      const nnGrid = document.getElementById('fpNowNextGrid');
      const connectBar = document.getElementById('fpConnectBar');
      const intel = this.intel || normalizeIntelPayload(null, this.posts, this.spotStatsMap);

      if (nnGrid) {
        const w = intel.taipeiWeather;
        const weatherChip = w && w.tempC !== null
          ? `<span class="fp-nownext-weather-chip">${escapeHtml(w.icon || '🌤️')} 台北 ${escapeHtml(String(w.tempC))}°C ‧ ${escapeHtml(w.label)}（降雨 ${w.rainProb !== null ? `${w.rainProb}%` : '--'}）</span>`
          : `<span class="fp-nownext-weather-chip">🕒 台灣時段 ${escapeHtml(intel.currentSlotLabel)}</span>`;
        const rawTl = Array.isArray(intel.nowAndNext.flightTimeline) ? intel.nowAndNext.flightTimeline : [];
        const tlIn = rawTl.filter((x) => x.dir !== 'out');
        const tlOut = rawTl.filter((x) => x.dir === 'out');
        const liveTicker = (tlIn.length > 0 && tlOut.length > 0)
          ? [...tlIn.slice(0, 3), ...tlOut.slice(0, 2)].sort((a, b) => (Number(a.effectiveMs || 0) - Number(b.effectiveMs || 0)))
          : rawTl.slice(0, 5);
        nnGrid.innerHTML = `
          <article class="fp-nownext-card is-now">
            <div class="fp-nownext-head">
              <span class="fp-nownext-eyebrow">⚡ 此刻正在發生什麼（即時情報）</span>
              ${weatherChip}
            </div>
            <div class="fp-nownext-headline">${escapeHtml(intel.nowAndNext.nowHeadline)}</div>
            <ul class="fp-nownext-list">
              ${intel.nowAndNext.nowBullets.slice(0, 3).map((b) => `<li>${escapeHtml(b)}</li>`).join('')}
            </ul>
            <div class="fp-nownext-footer">
              <span>整合：官方機場班表 × 即時雷達 × 台北天氣</span>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="jump-favorite-shops">☕ 32 間外國人最愛名店 →</button>
                <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="switch-subview" data-view="flights">✈️ 看完整起降時刻 →</button>
              </div>
            </div>
          </article>

          <article class="fp-nownext-card is-next">
            <div class="fp-nownext-head">
              <span class="fp-nownext-eyebrow">🔮 未來 2–6 小時外國人接下來會去哪</span>
              <span class="fp-nownext-weather-chip">⏱️ 官方起降時刻 × 北部 16 站推演</span>
            </div>
            <div class="fp-nownext-headline">${escapeHtml(intel.nowAndNext.nextHeadline)}</div>
            <ul class="fp-nownext-list">
              ${intel.nowAndNext.nextBullets.slice(0, 3).map((b) => `<li>${escapeHtml(b)}</li>`).join('')}
            </ul>
            ${liveTicker.length > 0 ? `
              <div class="fp-nn-flight-ticker" aria-label="最即時起降國際航班時刻">
                <div class="fp-nn-ticker-title">⏱️ 最即時國際班機起降時刻（表定 ➔ 預估／實際）</div>
                <div class="fp-nn-ticker-list">
                  ${liveTicker.map((ft) => {
                    const isIn = ft.dir !== 'out';
                    const mainTime = ft.estimatedTime || ft.scheduledTime || ft.timeStr || '--:--';
                    const schedNote = ft.scheduledTime && ft.estimatedTime && ft.scheduledTime !== ft.estimatedTime
                      ? `表定 ${ft.scheduledTime}`
                      : (ft.scheduledTime ? '表定準點' : '');
                    const routeTxt = isIn
                      ? `${ft.remoteName || ft.city} ➔ ${ft.twAirport}`
                      : `${ft.twAirport} ➔ ${ft.remoteName || ft.city}`;
                    const gateTxt = [ft.terminal, ft.gate ? `${ft.gate}門` : ''].filter(Boolean).join(' ');
                    return `
                      <div class="fp-nn-ticker-row is-clickable fp-focusable" tabindex="0" role="button"
                        data-fp-action="open-flight-detail" data-flight-no="${escapeHtml(ft.flightNo)}" data-flight-dir="${isIn ? 'in' : 'out'}" data-tw-airport="${escapeHtml(ft.twAirport || 'TPE')}" data-sched-time="${escapeHtml(ft.scheduledTime || ft.estimatedTime || '')}"
                        title="點擊展開此航班通關時間軸、進城交通與該國旅客落地熱門飯店／名店">
                        <span class="fp-nn-dir ${isIn ? 'is-in' : 'is-out'}">${isIn ? '🛬 落地' : '🛫 起飛'}</span>
                        <span class="fp-nn-time">${escapeHtml(mainTime)}</span>
                        <span class="fp-nn-flt">${escapeHtml(ft.flag)} <strong>${escapeHtml(ft.flightNo)}</strong> ${escapeHtml(ft.airline)} ‧ ${escapeHtml(routeTxt)}${gateTxt ? ` (${escapeHtml(gateTxt)})` : ''}</span>
                        <span class="fp-nn-meta">
                          ${schedNote ? `<small>${escapeHtml(schedNote)}</small>` : ''}
                          ${this._formatFlightDelayPill(ft.delayMin, ft.status)}
                          ${ft.radarLive ? '<span class="fp-radar-dot" title="ADS-B 空中雷達即時鎖定">📡</span>' : ''}
                          <span class="fp-tap-hint">🔎</span>
                        </span>
                      </div>
                    `;
                  }).join('')}
                </div>
              </div>
            ` : ''}
            <div class="fp-nownext-footer">
              <span>依真實起降時刻＋落地國別＋天候綜合推算</span>
              <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="switch-subview" data-view="north">🚇 看北部車站時段雷達 →</button>
            </div>
          </article>
        `;
      }

      if (connectBar) {
        const keys = loadByokKeys();
        const hasGoogle = Boolean(keys.googlePlacesKey);
        const googleImportedCount = this.sourceStats.google || 0;
        if (this.connectDismissed && !hasGoogle) {
          connectBar.hidden = true;
          connectBar.innerHTML = '';
        } else {
          connectBar.hidden = false;
          connectBar.innerHTML = `
            <div class="fp-connect-info">
              <div class="fp-connect-title">
                <span>⭐ Google 地圖外國人評論 ＆ IG／Threads 預覽</span>
                <span class="fp-status-pill ${hasGoogle ? 'is-on' : 'is-off'}">${hasGoogle ? `● Google Places 已啟用${googleImportedCount > 0 ? `（${googleImportedCount} 則）` : ''}` : '○ 免費 Google Key 選配'}</span>
              </div>
              <div class="fp-connect-desc">
                已自動收錄 8 國開放旅遊論壇、YouTube 實拍、Bluesky、Mastodon 與 Flickr；填入個人免費 Google Key 即可一鍵併入 Google 地圖評論，或免金鑰即時預覽 IG／Threads／TikTok 公開貼文。
              </div>
            </div>
            <div class="fp-connect-actions">
              ${hasGoogle ? `
                <button type="button" class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" data-fp-action="import-google-reviews" ${this.googleImporting ? 'disabled' : ''}>
                  ${this.googleImporting ? '⏳ 匯入中...' : '⭐ 匯入五大景點 Google 評論'}
                </button>
              ` : `
                <button type="button" class="fp-btn fp-btn-sm fp-btn-warm fp-focusable" tabindex="0" data-fp-action="open-byok">
                  🔑 設定 Google Key
                </button>
              `}
              <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="open-byok">
                🔗 預覽 IG／Threads
              </button>
              ${!hasGoogle ? `<button type="button" class="fp-connect-dismiss fp-focusable" tabindex="0" data-fp-action="dismiss-connect-bar" aria-label="收合此提示" title="收合此提示（隨時可由上方「進階串接」開啟）">&times;</button>` : ''}
            </div>
          `;
        }
      }
    }

    async _importGoogleReviewsToFeed() {
      const keys = loadByokKeys();
      if (!keys.googlePlacesKey) {
        this.openByokModal();
        return;
      }
      if (this.googleImporting) return;
      this.googleImporting = true;
      this._renderOverviewTopCards();
      showToastMsg('正在向 Google Places API (New) 抓取五大北部熱門景點最新外國人評論...', 'info');

      const targetIds = ['jiufen', 'taipei-101', 'ximending', 'yongkang-street', 'raohe-night-market'];
      const imported = [];
      try {
        const tasks = targetIds.map((sid) => {
          const sp = SPOTS_BY_ID.get(sid);
          return sp ? fetchSpotGoogleReviews(sp, keys.googlePlacesKey).then((res) => ({ sp, res })) : Promise.resolve(null);
        });
        const settled = await Promise.allSettled(tasks);
        for (let i = 0; i < settled.length; i++) {
          const r = settled[i];
          if (r.status !== 'fulfilled' || !r.value || !r.value.res || r.value.res.error || r.value.res.needsKey) continue;
          const { sp, res } = r.value;
          const photos = (res.photos || []).slice(0, 2).map((u) => ({ url: u, thumb: u, alt: `${sp.name} Google 地圖實拍` }));
          const reviews = res.reviews || [];
          for (let j = 0; j < reviews.length; j++) {
            const rv = reviews[j];
            const origText = rv.text || rv.orig || rv.textZh || rv.zh || '';
            const zhText = rv.textZh || rv.zh || '';
            if (!origText) continue;
            const norm = normalizePost({
              id: `gmaps_${sp.id}_${j}_${simpleHash((rv.author || '') + origText.slice(0, 30))}`,
              source: 'google',
              url: res.mapsUrl || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(sp.googleQuery || sp.name)}`,
              createdAt: rv.publishTime || new Date(Date.now() - j * 3600 * 1000).toISOString(),
              lang: rv.lang || 'auto',
              text: `${rv.rating ? `⭐ ${rv.rating}/5 ｜ ` : ''}${origText}`,
              translatedText: zhText ? `${rv.rating ? `⭐ ${rv.rating}/5 ｜ ` : ''}${zhText}` : '',
              images: j === 0 ? photos : [],
              spots: [sp.id],
              category: sp.id === 'yongkang-street' || sp.id === 'raohe-night-market' ? 'food' : 'scenic',
              author: {
                name: rv.author || 'Google 地圖在地嚮導',
                handle: `Google Maps ‧ ${sp.name}`,
                profileUrl: rv.authorUri || res.mapsUrl || '',
                trackable: false
              }
            });
            if (norm) imported.push(norm);
          }
        }
        if (imported.length > 0) {
          const merged = mergeAndDedupePosts([imported, this.posts]);
          this._applyLoadedData(merged, null);
          showToastMsg(`已成功匯入 ${imported.length} 則 Google 地圖最新外國人雙語評論！`, 'success');
        } else {
          showToastMsg('Google Places API 未回傳評論，請檢查金鑰權限是否已啟用 Places API (New)', 'warning');
        }
      } catch (err) {
        showToastMsg(`Google 評論匯入失敗：${err && err.message ? err.message : '網路異常'}`, 'error');
      } finally {
        this.googleImporting = false;
        this._renderOverviewTopCards();
      }
    }

    /* ---------------- 子分頁 2：北部地區全維度專區 ---------------- */
    _computeStationScore(st, slotKey, countryKey) {
      const resolvedSlot = slotKey === 'now' ? this.intel.currentSlotId : slotKey;
      const baseSlot = Number((st.bySlot && st.bySlot[resolvedSlot]) || 55);
      let score = baseSlot;
      if (countryKey && countryKey !== 'all') {
        const backendKey = countryKey === 'US' ? 'US_EU' : (countryKey === 'SGMY' ? 'SG_MY' : countryKey);
        if (st.countrySlotScores && st.countrySlotScores[backendKey] && Number.isFinite(Number(st.countrySlotScores[backendKey][resolvedSlot]))) {
          score = Number(st.countrySlotScores[backendKey][resolvedSlot]);
        } else {
          const cw = Number((st.byCountry && st.byCountry[countryKey]) || 75);
          score = Math.round(baseSlot * 0.58 + cw * 0.42);
        }
      }
      if (slotKey === 'now') {
        score += (Number(st.flightBoost) || 0) + (Number(st.livePostBoost) || 0);
      }
      return Math.max(8, Math.min(100, Math.round(score)));
    }

    _renderNorthView() {
      const container = document.getElementById('fpSubView_north');
      if (!container) return;
      const intel = this.intel;
      const stations = intel.northernHub.stations || [];
      const activeSlotObj = NORTH_TIME_SLOTS.find((s) => s.id === this.northSlot) || NORTH_TIME_SLOTS[0];
      const resolvedSlotId = this.northSlot === 'now' ? intel.currentSlotId : this.northSlot;
      const activeCountryObj = COUNTRY_FILTER_META.find((c) => c.id === this.northCountry) || COUNTRY_FILTER_META[0];

      const scoredStations = stations.map((st) => {
        const score = this._computeStationScore(st, this.northSlot, this.northCountry);
        const level = score >= 82 ? 'hot' : (score >= 60 ? 'warm' : 'cool');
        const levelLabel = score >= 82 ? '極高頻聚集' : (score >= 60 ? '活躍人潮' : '流暢舒適');
        return { st, score, level, levelLabel };
      }).sort((a, b) => b.score - a.score);

      const selectedEntry = scoredStations.find((x) => x.st.id === this.selectedStationId) || scoredStations[0];
      if (selectedEntry) this.selectedStationId = selectedEntry.st.id;

      // 篩選選定車站周邊貼文（嚴格依最新時間排序）
      const stPosts = selectedEntry
        ? this.posts.filter((p) => {
            const spotMatch = Array.isArray(selectedEntry.st.spotIds) && p.spots.some((sp) => selectedEntry.st.spotIds.includes(sp.id));
            const kwMatch = Array.isArray(selectedEntry.st.keywords) && selectedEntry.st.keywords.some((kw) => `${p.text} ${p.textZh}`.toLowerCase().includes(String(kw).toLowerCase()));
            const countryMatch = this.northCountry === 'all' || activeCountryObj.langGroups.length === 0 || activeCountryObj.langGroups.includes(p.langGroup);
            return (spotMatch || kwMatch) && countryMatch;
          }).sort((a, b) => b.timestampMs - a.timestampMs)
        : [];

      const stCams = selectedEntry
        ? findMatchingCamerasForSpot({ lat: selectedEntry.st.lat, lon: selectedEntry.st.lon, name: selectedEntry.st.shortName, camKeywords: selectedEntry.st.camKeywords }, 3)
        : [];

      const sysTagClass = (sys) => {
        if (/機捷/.test(sys)) return 'sys-airport';
        if (/高鐵/.test(sys)) return 'sys-hsr';
        if (/台鐵/.test(sys)) return 'sys-tra';
        return 'sys-mrt';
      };

      // 若骨架尚未建立才重建整個 DOM，避免反覆銷毀 Leaflet 地圖容器
      if (!document.getElementById('fpNorthStationMap')) {
        container.innerHTML = `
          <div class="fp-subview-banner">
            <div class="fp-subview-banner-top">
              <div>
                <div class="fp-subview-heading">🚇 北部地區全維度專區（16 大車站分時段 × 國別雷達 ‧ 移動路線 ‧ 食宿景點）</div>
                <div class="fp-subview-desc">聚焦北北基桃全台灣外國人密度最高之捷運、機捷、高鐵、台鐵與跨縣市公車樞紐。自由切換時段與國家，檢視各站外國旅客出現頻率、即時航班加成與最新實拍評論。</div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="north-jump-feed" data-cat="scenic">📍 北部最新景點動態</button>
                <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="north-jump-feed" data-cat="food">🍜 北部最新飲食動態</button>
                <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="north-jump-feed" data-cat="stay">🏨 北部最新住宿動態</button>
              </div>
            </div>
            <div class="fp-filter-row">
              <span class="fp-filter-row-label">🕒 觀察時段</span>
              <div class="fp-pill-strip" id="fpNorthSlotPills"></div>
            </div>
            <div class="fp-filter-row">
              <span class="fp-filter-row-label">🌏 篩選國家</span>
              <div class="fp-pill-strip" id="fpNorthCountryPills"></div>
            </div>
            <div id="fpNorthNightOpsNote" class="fp-night-ops-banner" hidden></div>
          </div>

          <section class="fp-north-stage" aria-label="北部 16 大車站地圖與外籍出現頻率排行">
            <div class="fp-panel">
              <div class="fp-panel-header">
                <div>
                  <div class="fp-panel-title" id="fpNorthMapTitle">🗺️ 北部 16 大外籍熱門車站即時熱力圖</div>
                  <div class="fp-panel-sub">點擊任一車站圓點檢視轉乘時間、4K 實況鏡頭與該站最新外國人實拍評論</div>
                </div>
              </div>
              <div class="fp-north-map-wrapper">
                <div id="fpNorthStationMap" class="fp-leaflet-map" aria-label="北部大眾運輸車站外籍頻率地圖"></div>
                <div class="fp-map-toolbar">
                  <button type="button" id="fpBtnToggleNorthDrag" class="fp-map-tool-btn fp-map-drag-btn fp-focusable" tabindex="0" data-fp-action="toggle-north-map-drag">🔒 拖曳地圖</button>
                  <button type="button" class="fp-map-tool-btn fp-focusable" tabindex="0" data-fp-action="north-reset-map">🔄 重設北部視角</button>
                </div>
                <div class="fp-map-legend">
                  <span class="fp-legend-item"><span class="fp-legend-dot" style="background:#f43f5e;"></span>極高頻 (82+)</span>
                  <span class="fp-legend-item"><span class="fp-legend-dot" style="background:#fb923c;"></span>活躍 (60–81)</span>
                  <span class="fp-legend-item"><span class="fp-legend-dot" style="background:#10b981;"></span>舒適 (&lt;60)</span>
                </div>
              </div>
            </div>

            <aside class="fp-panel">
              <div class="fp-panel-header">
                <div>
                  <div class="fp-panel-title" id="fpNorthRankTitle">🏆 北部車站外籍出現頻率榜</div>
                  <div class="fp-panel-sub">依即時航班波段 × 社群打卡 × 分時觀光權重綜合推算</div>
                </div>
              </div>
              <div class="fp-station-rank-body" id="fpNorthStationList"></div>
            </aside>
          </section>

          <section class="fp-station-drawer" id="fpNorthStationDrawer" aria-label="選定車站深度資訊"></section>

          <div class="fp-section-heading-row">
            <div class="fp-feed-title">🚌 北部外國人 10 大熱門移動方式與交通時間矩陣</div>
            <div class="fp-panel-sub">完整涵蓋機捷、北捷、高鐵、台鐵平溪線與 965 / 1062 / 1815 / 1819 跨區公車</div>
          </div>
          <section class="fp-routes-grid" id="fpNorthRoutesGrid"></section>
        `;
      }

      // 更新膠囊、排行榜、抽屜、路線與地圖標記
      const slotWrap = document.getElementById('fpNorthSlotPills');
      if (slotWrap) {
        slotWrap.innerHTML = NORTH_TIME_SLOTS.map((s) => `
          <button type="button" class="fp-pill fp-focusable ${this.northSlot === s.id ? 'active' : ''}" tabindex="0"
            data-fp-action="north-slot" data-val="${s.id}">${escapeHtml(s.label)}</button>
        `).join('');
      }
      const cWrap = document.getElementById('fpNorthCountryPills');
      if (cWrap) {
        cWrap.innerHTML = COUNTRY_FILTER_META.map((c) => `
          <button type="button" class="fp-pill fp-focusable ${this.northCountry === c.id ? 'active' : ''}" tabindex="0"
            data-fp-action="north-country" data-val="${c.id}">${c.flag} ${escapeHtml(c.label)}</button>
        `).join('');
      }

      const mapTitle = document.getElementById('fpNorthMapTitle');
      if (mapTitle) {
        const slotTxt = this.northSlot === 'now' ? `此刻即時 (${resolvedSlotId})` : activeSlotObj.short;
        mapTitle.textContent = `🗺️ 北部 16 大車站外籍頻率圖 ‧ ${activeCountryObj.flag} ${activeCountryObj.label} × ${slotTxt}`;
      }

      const nightNoteEl = document.getElementById('fpNorthNightOpsNote');
      if (nightNoteEl) {
        const curOps = getTaiwanTransitOps(Date.now());
        const showNightBanner = this.northSlot === 'now' && (!curOps.airportMrtOpen || !curOps.taipeiMrtOpen);
        nightNoteEl.hidden = !showNightBanner;
        if (showNightBanner) {
          nightNoteEl.textContent = '🌙 台灣目前為深夜軌道停駛時段（桃園機捷 23:35 收班／高鐵 23:35 收班／台北捷運 00:35 收班，清晨 05:55–06:15 陸續發車）。此刻已停駛之軌道月台顯示休眠狀態；可點擊上方其他時段預覽日間人流。';
        }
      }

      const listEl = document.getElementById('fpNorthStationList');
      if (listEl) {
        listEl.innerHTML = scoredStations.map((item, idx) => {
          const st = item.st;
          const isSel = st.id === this.selectedStationId;
          const showClosed = this.northSlot === 'now' && st.isRailOpenNow === false;
          return `
            <div class="fp-station-card fp-focusable ${isSel ? 'is-selected' : ''} ${showClosed ? 'is-rail-closed' : ''}" tabindex="0"
              data-fp-action="select-station" data-station-id="${escapeHtml(st.id)}">
              <div class="fp-station-head">
                <div class="fp-station-title-wrap">
                  <span class="fp-rank-num ${idx < 3 ? 'is-top' : ''}">${idx + 1}</span>
                  <span class="fp-station-name">${escapeHtml(st.shortName)}</span>
                  ${st.systems.map((sy) => `<span class="fp-sys-tag ${sysTagClass(sy)}">${escapeHtml(sy)}</span>`).join('')}
                  ${showClosed ? '<span class="fp-rail-closed-tag">🌙 軌道已收班</span>' : ''}
                  ${this.northSlot === 'now' && !showClosed && st.flightBoost > 0 ? `<span class="fp-flight-boost-tag">✈️ +${st.flightBoost}</span>` : ''}
                </div>
                <span class="fp-heat-badge is-${showClosed ? 'cool' : item.level}">${showClosed ? '休眠' : `${item.score} 分 ‧ ${item.levelLabel}`}</span>
              </div>
              <div class="fp-bar-track"><div class="fp-bar-fill level-${showClosed ? 'low' : item.level}" style="width:${item.score}%;"></div></div>
              <div style="display:flex;justify-content:space-between;gap:8px;font-size:0.72rem;color:var(--text-muted);">
                <span>${escapeHtml(showClosed && st.railStatusLabel ? st.railStatusLabel : ((st.transfers && st.transfers[0]) || ''))}</span>
                <span>${st.livePostBoost > 0 ? '📸 有最新實拍' : '點選看詳情 →'}</span>
              </div>
            </div>
          `;
        }).join('');
      }

      const drawerEl = document.getElementById('fpNorthStationDrawer');
      if (drawerEl && selectedEntry) {
        const st = selectedEntry.st;
        const showDrawerClosed = this.northSlot === 'now' && st.isRailOpenNow === false;
        const gMapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(st.googleQuery || st.name)}`;
        const igUrl = `https://www.instagram.com/explore/tags/${encodeURIComponent(st.igTag || st.shortName)}/`;
        const threadsUrl = `https://www.threads.net/search?q=${encodeURIComponent(st.shortName + ' 台灣')}&serp_type=default`;
        const topCList = Object.entries(st.byCountry || {})
          .sort((a, b) => b[1] - a[1])
          .slice(0, 4)
          .map(([cc, sc]) => {
            const cm = COUNTRY_FILTER_META.find((x) => x.id === cc) || { flag: '🌏', label: cc };
            return `<span class="fp-zone-tag">${cm.flag} ${escapeHtml(cm.label)} ${sc}分</span>`;
          }).join('');

        drawerEl.innerHTML = `
          <div class="fp-drawer-header">
            <div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <h3 style="margin:0;font-size:1.05rem;font-weight:800;color:var(--text-main);">📍 ${escapeHtml(st.name)}</h3>
                ${showDrawerClosed
                  ? '<span class="fp-rail-closed-tag">🌙 軌道已收班 ‧ 休眠中</span>'
                  : `<span class="fp-heat-badge is-${selectedEntry.level}">${selectedEntry.score} 分 ‧ ${selectedEntry.levelLabel}</span>`}
                ${this.northSlot === 'now' && !showDrawerClosed && st.flightBoost > 0 ? `<span class="fp-flight-boost-tag">✈️ 即時航班加成 +${st.flightBoost}</span>` : ''}
              </div>
              <div style="font-size:0.78rem;color:var(--text-muted);margin-top:4px;">
                ${escapeHtml(showDrawerClosed && st.railStatusLabel ? `${st.railStatusLabel} ‧ ` : '')}${escapeHtml(st.typicalReason || '北部核心外國人轉乘與觀光集散車站')} ‧ 觀察口徑：${escapeHtml(activeCountryObj.flag + ' ' + activeCountryObj.label)} × ${escapeHtml(activeSlotObj.label)}
              </div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <a class="fp-zone-link" href="${escapeHtml(gMapsUrl)}" target="_blank" rel="noopener noreferrer">🗺️ Google 地圖評論</a>
              <a class="fp-zone-link" href="${escapeHtml(igUrl)}" target="_blank" rel="noopener noreferrer">📷 IG 即時打卡</a>
              <a class="fp-zone-link" href="${escapeHtml(threadsUrl)}" target="_blank" rel="noopener noreferrer">🧵 Threads 討論</a>
            </div>
          </div>

          <div class="fp-drawer-grid">
            <div class="fp-drawer-box">
              <div class="fp-drawer-box-title">🚆 關鍵轉乘與移動耗時</div>
              <ul class="fp-nownext-list">
                ${(st.transfers || []).map((tr) => `<li>${escapeHtml(tr)}</li>`).join('')}
              </ul>
            </div>
            <div class="fp-drawer-box">
              <div class="fp-drawer-box-title">🌏 該站主力外籍客源與分時走勢</div>
              <div class="fp-zone-tags">${topCList}</div>
              <div style="font-size:0.73rem;color:var(--text-muted);line-height:1.5;margin-top:4px;">
                各時段熱度：${Object.entries(st.bySlot || {}).map(([k, v]) => `${k} (${v})`).join(' · ')}
              </div>
            </div>
            <div class="fp-drawer-box">
              <div class="fp-drawer-box-title">📹 站點周邊 4K 即時實況鏡頭</div>
              ${stCams.length > 0 ? stCams.map((entry) => {
                const cam = entry && entry.cam ? entry.cam : entry;
                const dText = entry && entry.distKm !== null && Number.isFinite(Number(entry.distKm)) ? `${Number(entry.distKm).toFixed(1)}km` : '鄰近';
                return `
                  <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="open-cam" data-cam-id="${escapeHtml(cam.id)}" style="justify-content:space-between;width:100%;">
                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">📹 ${escapeHtml(cam.name)}</span>
                    <span style="color:var(--fp-accent);font-family:var(--font-mono);flex-shrink:0;">${escapeHtml(dText)}</span>
                  </button>
                `;
              }).join('') : '<div style="font-size:0.76rem;color:var(--text-muted);">鄰近站點實況鏡頭待載入，可點左側地圖探索鄰近景點。</div>'}
            </div>
          </div>

          <div>
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;flex-wrap:wrap;gap:6px;">
              <strong style="font-size:0.86rem;color:var(--text-main);">📸 ${escapeHtml(st.shortName)} 周邊最新外國人實拍與評論（依最新時間排序 ‧ ${stPosts.length} 則）</strong>
              <span style="font-size:0.73rem;color:var(--text-muted);">點「🌍 追蹤世界動向」可查該外國人完整世界軌跡</span>
            </div>
            ${stPosts.length > 0
              ? `<div class="fp-feed-grid">${stPosts.slice(0, 6).map((p) => this._renderPostCardHtml(p)).join('')}</div>`
              : `<div class="fp-honest-note">目前公開串流中尚無「${escapeHtml(st.shortName)} × ${escapeHtml(activeCountryObj.label)}」的近期直接打卡貼文，可切換為「🌐 全部國家」或直接點擊上方 Google 地圖／IG／Threads 即時打卡按鈕查看最新現場動態。</div>`
            }
          </div>
        `;
      }

      const routesEl = document.getElementById('fpNorthRoutesGrid');
      if (routesEl) {
        routesEl.innerHTML = (intel.northernHub.mobilityRoutes || []).map((r) => `
          <article class="fp-route-card">
            <div class="fp-route-top">
              <div class="fp-route-name">🧭 ${escapeHtml(r.title)}</div>
              <span class="fp-route-time-pill">⏱️ ${escapeHtml(r.duration)}</span>
            </div>
            <div class="fp-zone-tags">
              ${(r.modes || []).map((m) => `<span class="fp-sys-tag sys-mrt">${escapeHtml(m)}</span>`).join('')}
              <span class="fp-zone-tag">💰 ${escapeHtml(r.fare)}</span>
              <span class="fp-zone-tag">🔥 尖峰 ${escapeHtml(r.peakSlot)}</span>
            </div>
            <div class="fp-route-meta">
              <span>主力客源：${(r.countries || []).join(' ')}</span>
            </div>
            ${r.note ? `<div style="font-size:0.75rem;color:var(--text-muted);line-height:1.45;">${escapeHtml(r.note)}</div>` : ''}
          </article>
        `).join('');
      }

      this._renderNorthMapOverlays(scoredStations);
    }

    async _initNorthMap() {
      const el = document.getElementById('fpNorthStationMap');
      if (!el || this.northMap || this._northMapInFlight) return;
      this._northMapInFlight = true;
      try {
        const L = typeof global.ensureLeafletLoaded === 'function' ? await global.ensureLeafletLoaded() : global.L;
        if (!L || this.northMap) return;
        const isTouchCoarse = Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
        this.northMapInteractive = !isTouchCoarse;
        this.northMap = L.map(el, {
          center: [25.065, 121.48],
          zoom: 11,
          minZoom: 9,
          maxZoom: 16,
          scrollWheelZoom: false,
          dragging: !isTouchCoarse
        });
        this.northMap.on('focus click', () => {
          if (!isTouchCoarse && this.northMap) this.northMap.scrollWheelZoom.enable();
        });
        this.northMap.on('mouseout', () => {
          if (!isTouchCoarse && this.northMap) this.northMap.scrollWheelZoom.disable();
        });
        const dragBtn = document.getElementById('fpBtnToggleNorthDrag');
        if (dragBtn) {
          dragBtn.hidden = !isTouchCoarse;
          dragBtn.classList.toggle('active', this.northMapInteractive);
        }
        this.northTileLayer = this._createTileLayer(L, this._getCurrentTheme()).addTo(this.northMap);
        this.northOverlayLayer = L.layerGroup().addTo(this.northMap);
        this._renderNorthView();
        setTimeout(() => { try { this.northMap.invalidateSize(true); } catch (_) {} }, 200);
      } catch (err) {
        console.warn('[ForeignPulse] North map init failed:', err);
      } finally {
        this._northMapInFlight = false;
      }
    }

    _renderNorthMapOverlays(scoredStations) {
      if (!this.northMap || !this.northOverlayLayer || !global.L) return;
      const L = global.L;
      this.northOverlayLayer.clearLayers();

      // 繪製機場捷運與東北角兩條核心外籍動脈底線
      const keyPolylines = [
        [[25.0133, 121.2149], [25.0797, 121.2342], [25.0478, 121.5170], [25.0421, 121.5082]], // 高鐵桃園-機場-北車-西門
        [[25.0478, 121.5170], [25.0501, 121.5782], [25.1089, 121.8062], [25.1319, 121.7389]]  // 北車-松山-瑞芳-基隆
      ];
      keyPolylines.forEach((pts) => {
        L.polyline(pts, { color: '#38bdf8', weight: 2.2, opacity: 0.45, dashArray: '6 6' }).addTo(this.northOverlayLayer);
      });

      const list = scoredStations || [];
      for (let i = 0; i < list.length; i++) {
        const { st, score, level, levelLabel } = list[i];
        const isSel = st.id === this.selectedStationId;
        const fillColor = level === 'hot' ? '#f43f5e' : (level === 'warm' ? '#fb923c' : '#10b981');
        const radius = isSel ? 13 : (level === 'hot' ? 10 : (level === 'warm' ? 8 : 6.5));
        const mk = L.circleMarker([st.lat, st.lon], {
          radius,
          color: isSel ? '#ffffff' : 'rgba(255,255,255,0.78)',
          weight: isSel ? 3 : 1.5,
          fillColor,
          fillOpacity: 0.9
        });
        mk.bindTooltip(
          `<strong>${escapeHtml(st.shortName)}</strong> (${score}分 ‧ ${levelLabel})<br/>${escapeHtml(st.systems.join(' / '))}`,
          { className: 'fp-leaflet-tooltip', direction: 'top' }
        );
        mk.on('click', () => {
          this.selectedStationId = st.id;
          this._renderNorthView();
          const drawer = document.getElementById('fpNorthStationDrawer');
          if (drawer) {
            drawer.classList.remove('is-flash');
            void drawer.offsetWidth;
            drawer.classList.add('is-flash');
            if (window.innerWidth <= 1160) {
              setTimeout(() => drawer.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
            }
          }
        });
        mk.addTo(this.northOverlayLayer);
      }
    }

    /* ---------------- 子分頁 3：全台 4 大國際機場即時航班出入境與車站推算 ---------------- */
    _renderFlightsView() {
      const container = document.getElementById('fpSubView_flights');
      if (!container) return;
      const fl = this.intel.flights;
      const sum = fl.summary;

      const filterFn = (item) => {
        if (this.flightCountry !== 'all' && item.countryCode !== this.flightCountry) return false;
        if (this.flightAirport !== 'all' && item.twAirport !== this.flightAirport) return false;
        return true;
      };
      const filteredIn = (fl.arrivals || []).filter(filterFn);
      const filteredOut = (fl.departures || []).filter(filterFn);
      const maxCountryFlights = Math.max(1, ...(fl.byCountry || []).map((c) => Math.max(c.arrivals, c.departures)));

      const airportTabs = [
        { id: 'all', label: `全部 4 機場 (${sum.arrivalsCount + sum.departuresCount})` },
        { id: 'TPE', label: `✈️ 桃園 TPE (${sum.tpeArrivals + sum.tpeDepartures})` },
        { id: 'TSA', label: `✈️ 松山 TSA (${sum.tsaArrivals + sum.tsaDepartures})` },
        { id: 'KHH', label: `✈️ 高雄小港 KHH (${(sum.khhArrivals || 0) + (sum.khhDepartures || 0)})` },
        { id: 'RMQ', label: `✈️ 台中清泉崗 RMQ (${(sum.rmqArrivals || 0) + (sum.rmqDepartures || 0)})` }
      ];
      const apPillCls = (ap) => ap === 'TSA' ? 'is-tsa' : (ap === 'KHH' ? 'is-khh' : (ap === 'RMQ' ? 'is-rmq' : ''));

      container.innerHTML = `
        <div class="fp-subview-banner">
          <div class="fp-subview-banner-top">
            <div>
              <div class="fp-subview-heading">✈️ 全台 4 大國際機場（桃園 TPE × 松山 TSA × 高雄小港 KHH × 台中 RMQ）即時航班與聯外車站推算</div>
              <div class="fp-subview-desc">透過台灣全空域即時 ADS-B / FlightRadar24 雷達同步追蹤北、中、南 4 大國際門戶進離場客機（自動排除國內線與全貨機），即時推算機捷 A12/A13、台北車站 A1、高鐵桃園 A18 與高捷 R4 小港／中台灣接駁波段。</div>
            </div>
            <span class="fp-status-pill ${sum.isLive ? 'is-on' : 'is-off'}">${sum.isLive ? '● 全台 4 機場即時雷達' : '○ 快照模式'}</span>
          </div>
          <div class="fp-kpi-grid">
            <div class="fp-kpi-card">
              <div class="fp-kpi-label"><span>🛬 即時進場入境班機</span><span>TPE ${sum.tpeArrivals} ‧ TSA ${sum.tsaArrivals} ‧ KHH ${sum.khhArrivals || 0} ‧ RMQ ${sum.rmqArrivals || 0}</span></div>
              <div class="fp-kpi-val is-cyan">${sum.arrivalsCount}</div>
              <div class="fp-kpi-meta">主力入境：${escapeHtml(sum.topInboundLabel)}</div>
            </div>
            <div class="fp-kpi-card">
              <div class="fp-kpi-label"><span>🛫 即時離場出境班機</span><span>TPE ${sum.tpeDepartures} ‧ TSA ${sum.tsaDepartures} ‧ KHH ${sum.khhDepartures || 0} ‧ RMQ ${sum.rmqDepartures || 0}</span></div>
              <div class="fp-kpi-val is-warm">${sum.departuresCount}</div>
              <div class="fp-kpi-meta">主力出境：${escapeHtml(sum.topOutboundLabel)}</div>
            </div>
            <div class="fp-kpi-card">
              <div class="fp-kpi-label">
                <span>${fl.airportTransitSurge[0]?.isNightClosed ? '🚌 桃園 24H 客運／專車' : '🚇 機捷 A12/A13 預測'}</span>
                <span>${fl.airportTransitSurge[0]?.isNightClosed ? '機捷已收班' : '通關 ＋45分'}</span>
              </div>
              <div class="fp-kpi-val ${fl.airportTransitSurge[0]?.isNightClosed ? 'is-cyan' : 'is-green'}">${fl.airportTransitSurge[0]?.levelLabel || '監測中'}</div>
              <div class="fp-kpi-meta">${escapeHtml(fl.airportTransitSurge[0]?.window || '')}</div>
            </div>
            <div class="fp-kpi-card">
              <div class="fp-kpi-label">
                <span>${fl.airportTransitSurge[1]?.isNightClosed ? '🌙 台北 A1／高鐵 A18' : '🏙️ 台北 A1 / 高雄 R4'}</span>
                <span>${fl.airportTransitSurge[1]?.isNightClosed ? '05:55 首班' : '進城轉乘窗'}</span>
              </div>
              <div class="fp-kpi-val is-violet">${fl.airportTransitSurge[1]?.levelLabel || '監測中'}</div>
              <div class="fp-kpi-meta">${escapeHtml(fl.airportTransitSurge[1]?.window || '')}</div>
            </div>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">🛫 台灣門戶</span>
            <div class="fp-pill-strip">
              ${airportTabs.map((ap) => `
                <button type="button" class="fp-pill fp-focusable ${this.flightAirport === ap.id ? 'active' : ''}" tabindex="0"
                  data-fp-action="flight-airport" data-val="${ap.id}">${escapeHtml(ap.label)}</button>
              `).join('')}
            </div>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">🌏 篩選國家</span>
            <div class="fp-pill-strip">
              ${FLIGHT_COUNTRY_FILTERS.map((cf) => `
                <button type="button" class="fp-pill fp-focusable ${this.flightCountry === cf.id ? 'active' : ''}" tabindex="0"
                  data-fp-action="flight-country" data-val="${cf.id}">${cf.flag} ${escapeHtml(cf.label)}</button>
              `).join('')}
            </div>
          </div>
          ${this.flightCountry !== 'all' ? (() => {
            const curF = FLIGHT_COUNTRY_FILTERS.find((x) => x.id === this.flightCountry) || { flag: '🌏', label: this.flightCountry };
            return `
              <div class="fp-cross-jump-bar">
                <span>🎯 已鎖定 ${curF.flag} ${escapeHtml(curF.label)} 航班（入境 ${filteredIn.length} 班 ／ 出境 ${filteredOut.length} 班）：</span>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  <button type="button" class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" data-fp-action="flight-jump-north">🚇 看該國北部 16 站動向 →</button>
                  <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="flight-jump-posts">💬 看該國在台最新動態 →</button>
                  <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="flight-country" data-val="all">✕ 看全部國家</button>
                </div>
              </div>
            `;
          })() : ''}
        </div>

        <section class="fp-surge-grid is-4col" aria-label="全台機場聯外大眾運輸車站湧入預測">
          ${(fl.airportTransitSurge || []).map((s) => `
            <article class="fp-surge-card level-${escapeHtml(s.level)} ${s.isNightClosed ? 'is-night-closed' : ''}">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                <div class="fp-surge-title">${escapeHtml(s.title)}</div>
                <span class="fp-heat-badge is-${s.isNightClosed ? 'cool' : (s.level === 'high' ? 'hot' : (s.level === 'low' ? 'cool' : 'warm'))}">${escapeHtml(s.levelLabel)}</span>
              </div>
              <div class="fp-surge-window">⏱️ ${escapeHtml(s.window)} ${s.role ? `‧ ${escapeHtml(s.role)}` : ''}</div>
              <div class="fp-zone-tags">
                ${(s.flags || []).map((f) => `<span class="fp-zone-tag">${escapeHtml(f)}</span>`).join('')}
              </div>
              <div style="font-size:0.76rem;color:var(--text-secondary);line-height:1.5;">${escapeHtml(s.note)}</div>
            </article>
          `).join('')}
        </section>

        <section class="fp-panel" style="padding:14px 16px;" aria-label="各國即時出入境航班對照">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:6px;">
            <div class="fp-panel-title">📊 各國即時入境 vs 出境班機分布（點擊國家可篩選下方班機明細）</div>
            <div class="fp-panel-sub">🔵 藍色＝入境來台 ‧ 🟠 橘色＝出境離台</div>
          </div>
          <div class="fp-dualbar-list">
            ${(fl.byCountry || []).length > 0 ? fl.byCountry.slice(0, 10).map((c) => `
              <div class="fp-dualbar-row fp-focusable ${this.flightCountry === c.code ? 'active' : ''}" tabindex="0"
                data-fp-action="flight-country" data-val="${this.flightCountry === c.code ? 'all' : escapeHtml(c.code)}">
                <div style="display:flex;justify-content:space-between;font-size:0.82rem;font-weight:800;">
                  <span>${escapeHtml(c.flag)} ${escapeHtml(c.name)}</span>
                  <span style="font-family:var(--font-mono);color:var(--text-muted);">入境 ${c.arrivals} 班 ／ 出境 ${c.departures} 班</span>
                </div>
                <div class="fp-dualbar-tracks">
                  <div class="fp-dualbar-side">
                    <span style="min-width:44px;">🛬 ${c.arrivals}</span>
                    <div class="fp-bar-track" style="flex:1;"><div class="fp-bar-fill is-inbound" style="width:${Math.round((c.arrivals / maxCountryFlights) * 100)}%;"></div></div>
                  </div>
                  <div class="fp-dualbar-side">
                    <span style="min-width:44px;">🛫 ${c.departures}</span>
                    <div class="fp-bar-track" style="flex:1;"><div class="fp-bar-fill is-outbound" style="width:${Math.round((c.departures / maxCountryFlights) * 100)}%;"></div></div>
                  </div>
                </div>
              </div>
            `).join('') : '<div class="fp-honest-note">目前空域雷達暫無國際航班統計，請點擊頂部「🔄 即時更新」重新擷取。</div>'}
          </div>
        </section>

        <section class="fp-flight-lists-grid" aria-label="即時入境與出境國際班機明細">
          <div class="fp-panel">
            <div class="fp-panel-header">
              <div>
                <div class="fp-panel-title">🛬 即時入境進場班機（顯示 ${filteredIn.length} 班${this.flightAirport === 'all' && this.flightCountry === 'all' && sum.arrivalsCount > filteredIn.length ? ` ／ 共追蹤 ${sum.arrivalsCount} 班` : ''}）</div>
                <div class="fp-panel-sub">融合官方機場班表與空中雷達：表定／預估落地時刻、航廈登機門、機型、行李轉盤與精準出關鐘點</div>
              </div>
            </div>
            <div class="fp-flight-list-body">
              ${filteredIn.length > 0 ? filteredIn.map((f) => {
                const estTime = f.estimatedTime || f.timeStr || '--:--';
                const schedTime = f.scheduledTime || '';
                const hasTimeDiff = schedTime && estTime && schedTime !== estTime;
                const delayBadge = this._formatFlightDelayPill(f.delayMin, f.status);
                const srcTag = f.radarLive
                  ? `<span class="fp-flt-src is-radar">📡 雷達即時${f.altFt > 0 ? ` ‧ ${f.altFt.toLocaleString()} ft` : ''}</span>`
                  : `<span class="fp-flt-src is-official">📋 官方班表</span>`;
                return `
                  <div class="fp-flight-item is-clickable fp-focusable" tabindex="0" role="button"
                    data-fp-action="open-flight-detail" data-flight-no="${escapeHtml(f.flightNo)}" data-flight-dir="in" data-tw-airport="${escapeHtml(f.twAirport || 'TPE')}" data-sched-time="${escapeHtml(f.scheduledTime || f.estimatedTime || '')}"
                    title="點擊檢視此班機完整通關時間軸、進城交通與該國旅客愛住飯店／名店">
                    <div class="fp-flight-item-top">
                      <span class="fp-flight-code">${escapeHtml(f.flag)} ${escapeHtml(f.flightNo)} ${escapeHtml(f.airline)}${f.aircraft ? ` <small class="fp-flt-ac">${escapeHtml(f.aircraft)}</small>` : ''}</span>
                      <span class="fp-airport-pill ${apPillCls(f.twAirport)}">${escapeHtml(f.remoteAirport || f.city)} ➔ ${escapeHtml(f.twAirport)}</span>
                    </div>
                    <div class="fp-flight-time-strip">
                      <div class="fp-flt-clock-block">
                        <span class="fp-flt-clock-label">${/已落地|已降落/.test(f.status) ? '實際落地' : '預估落地'}</span>
                        <strong class="fp-flt-clock-main">${escapeHtml(estTime)}</strong>
                        ${schedTime ? `<span class="fp-flt-clock-sched ${hasTimeDiff ? 'is-diff' : ''}">表定 ${escapeHtml(schedTime)}</span>` : ''}
                      </div>
                      <div class="fp-flt-status-group">
                        <span class="fp-flt-status-chip">${escapeHtml(f.status)}</span>
                        ${delayBadge}
                        ${srcTag}
                      </div>
                    </div>
                    <div class="fp-flight-meta-pills">
                      <span>🌍 出發：${escapeHtml(f.city)}（${escapeHtml(f.countryName)}）</span>
                      ${f.terminal ? `<span>🏢 ${escapeHtml(f.terminal)}</span>` : ''}
                      ${f.gate ? `<span>🚪 ${escapeHtml(f.gate)} 登機門</span>` : ''}
                      ${f.baggageCarousel ? `<span>🧳 ${escapeHtml(f.baggageCarousel)} 號轉盤</span>` : ''}
                      ${f.radarLive && Number.isFinite(Number(f.etaMin)) && Number.isFinite(Number(f.etaMin)) && Number(f.etaMin) > 0 ? `<span>⏳ 約 ${f.etaMin} 分落地</span>` : ''}
                      <span class="fp-flt-detail-cta">🔎 看通關與動向 →</span>
                    </div>
                    <div class="fp-flight-windows">
                      ${f.mrtWindow ? `<span>🚇 ${escapeHtml(f.mrtWindow)}</span>` : ''}
                      ${f.taipeiWindow ? `<span>🏙️ ${escapeHtml(f.taipeiWindow)}</span>` : ''}
                    </div>
                  </div>
                `;
              }).join('') : '<div class="fp-honest-note">目前所選機場／國家篩選條件下無正在進場之國際班機（註：松山 TSA／台中 RMQ 夜間宵禁時段通常無國際線）。</div>'}
            </div>
          </div>

          <div class="fp-panel">
            <div class="fp-panel-header">
              <div>
                <div class="fp-panel-title">🛫 即時出境離場班機（顯示 ${filteredOut.length} 班${this.flightAirport === 'all' && this.flightCountry === 'all' && sum.departuresCount > filteredOut.length ? ` ／ 共追蹤 ${sum.departuresCount} 班` : ''}）</div>
                <div class="fp-panel-sub">顯示官方表定與實際／預估起飛時刻、航廈登機門、報到櫃檯與離台客源國分布</div>
              </div>
            </div>
            <div class="fp-flight-list-body">
              ${filteredOut.length > 0 ? filteredOut.map((f) => {
                const estTime = f.estimatedTime || f.timeStr || '--:--';
                const schedTime = f.scheduledTime || '';
                const hasTimeDiff = schedTime && estTime && schedTime !== estTime;
                const delayBadge = this._formatFlightDelayPill(f.delayMin, f.status);
                const srcTag = f.radarLive
                  ? `<span class="fp-flt-src is-radar">📡 雷達即時${f.altFt > 0 ? ` ‧ ${f.altFt.toLocaleString()} ft` : ''}</span>`
                  : `<span class="fp-flt-src is-official">📋 官方班表</span>`;
                return `
                  <div class="fp-flight-item is-clickable fp-focusable" tabindex="0" role="button"
                    data-fp-action="open-flight-detail" data-flight-no="${escapeHtml(f.flightNo)}" data-flight-dir="out" data-tw-airport="${escapeHtml(f.twAirport || 'TPE')}" data-sched-time="${escapeHtml(f.scheduledTime || f.estimatedTime || '')}"
                    title="點擊檢視此離境班機報到時程、往機場交通與該國客群動態">
                    <div class="fp-flight-item-top">
                      <span class="fp-flight-code">${escapeHtml(f.flag)} ${escapeHtml(f.flightNo)} ${escapeHtml(f.airline)}${f.aircraft ? ` <small class="fp-flt-ac">${escapeHtml(f.aircraft)}</small>` : ''}</span>
                      <span class="fp-airport-pill ${apPillCls(f.twAirport)}">${escapeHtml(f.twAirport)} ➔ ${escapeHtml(f.remoteAirport || f.city)}</span>
                    </div>
                    <div class="fp-flight-time-strip is-out">
                      <div class="fp-flt-clock-block">
                        <span class="fp-flt-clock-label">${/已起飛|爬升/.test(f.status) ? '實際起飛' : '預估起飛'}</span>
                        <strong class="fp-flt-clock-main">${escapeHtml(estTime)}</strong>
                        ${schedTime ? `<span class="fp-flt-clock-sched ${hasTimeDiff ? 'is-diff' : ''}">表定 ${escapeHtml(schedTime)}</span>` : ''}
                      </div>
                      <div class="fp-flt-status-group">
                        <span class="fp-flt-status-chip">${escapeHtml(f.status)}</span>
                        ${delayBadge}
                        ${srcTag}
                      </div>
                    </div>
                    <div class="fp-flight-meta-pills">
                      <span>🌍 飛往：${escapeHtml(f.city)}（${escapeHtml(f.countryName)}）</span>
                      ${f.terminal ? `<span>🏢 ${escapeHtml(f.terminal)}</span>` : ''}
                      ${f.gate ? `<span>🚪 ${escapeHtml(f.gate)} 登機門</span>` : ''}
                      ${f.checkInCounter ? `<span>🎫 ${escapeHtml(f.checkInCounter)} 報到櫃檯</span>` : ''}
                      <span class="fp-flt-detail-cta">🔎 看報到與動向 →</span>
                    </div>
                  </div>
                `;
              }).join('') : '<div class="fp-honest-note">目前所選機場／國家篩選條件下無正在離場之國際班機。</div>'}
            </div>
          </div>
        </section>
      `;
    }

    /* ---------------- 子分頁 4：外國人最愛咖啡廳、特色名店 ＆ 在台飲食情報 ---------------- */
    _getFilteredFavoriteShops() {
      const allShops = Array.isArray(this.intel?.favoriteShops) ? this.intel.favoriteShops : [];
      const q = String(this.shopQuery || '').trim().toLowerCase();
      return allShops
        .filter((s) => {
          if (this.foodRegion === 'north' && s.region !== 'north') return false;
          if (this.foodRegion === 'central_south' && s.region === 'north') return false;
          if (this.foodCountry !== 'all' && !(s.countries || []).includes(this.foodCountry)) return false;
          if (this.shopCategory !== 'all' && s.category !== this.shopCategory) return false;
          if (q) {
            const hay = `${s.name} ${s.enName} ${s.city} ${s.area} ${s.station} ${s.signature} ${s.whyForeignersLove} ${(s.keywords || []).join(' ')}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        })
        .sort((a, b) => (Number(b.liveMentions || 0) - Number(a.liveMentions || 0)));
    }

    _renderFavoriteShopCardsHtml(shops) {
      if (!shops || shops.length === 0) {
        return '<div class="fp-honest-note">找不到符合條件的名店，請清除搜尋字詞或切換上方分類／地區篩選。</div>';
      }
      return shops.map((s) => {
        const gm = sanitizeHttpUrl(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(s.googleQuery || s.name)}`);
        const ig = sanitizeHttpUrl(`https://www.instagram.com/explore/tags/${encodeURIComponent(s.igTag || s.name)}/`);
        const naver = sanitizeHttpUrl(`https://search.naver.com/search.naver?query=${encodeURIComponent(s.naverQuery || s.name)}`);
        const tabelog = sanitizeHttpUrl(`https://www.google.com/search?q=${encodeURIComponent('site:tabelog.com ' + (s.tabelogQuery || s.name))}`);
        const liveCnt = Number(s.liveMentions || 0);
        const searchKw = (s.keywords && s.keywords[0]) || s.name.split('（')[0];
        return `
          <article class="fp-shop-card is-cat-${escapeHtml(s.category || 'cafe')}">
            <div class="fp-shop-head">
              <div style="min-width:0;flex:1;">
                <div class="fp-shop-name is-clickable fp-focusable" tabindex="0" role="button" data-fp-action="open-shop-detail" data-shop-id="${escapeHtml(s.id)}" title="點擊展開必點攻略、周邊景點與站內相關貼文">${escapeHtml(s.name)}</div>
                <div class="fp-shop-en">${escapeHtml(s.enName || '')}</div>
              </div>
              <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex-shrink:0;">
                <span class="fp-zone-tag is-${s.category === 'cafe' || s.category === 'tea' ? 'stay' : 'food'}">${escapeHtml(s.categoryLabel || '特色名店')}</span>
                ${liveCnt > 0
                  ? `<button type="button" class="fp-heat-badge is-hot fp-focusable" tabindex="0" data-fp-action="shop-jump-posts" data-kw="${escapeHtml(searchKw)}" title="點擊查看站內外國人討論此店的貼文">🔥 本輪點名 ${liveCnt} 則 →</button>`
                  : `<span class="fp-shop-flags">${(s.flags || []).join(' ')}</span>`}
              </div>
            </div>
            <div class="fp-shop-loc">📍 ${escapeHtml(s.city)} ‧ ${escapeHtml(s.area)}</div>
            <div class="fp-shop-loc">🚇 ${escapeHtml(s.station)}</div>
            <div class="fp-shop-sig"><strong>✨ 必點／必買：</strong>${escapeHtml(s.signature)}</div>
            <div class="fp-shop-why">${escapeHtml(s.whyForeignersLove)}</div>
            <div class="fp-shop-meta">
              <span>💰 ${escapeHtml(s.priceHint || '現場計價')}</span>
              <span>⏰ ${escapeHtml(s.peakHours || '')}</span>
            </div>
            <div class="fp-zone-links">
              <button type="button" class="fp-zone-link is-detail-btn fp-focusable" tabindex="0" data-fp-action="open-shop-detail" data-shop-id="${escapeHtml(s.id)}">🔎 完整攻略與細節</button>
              <a class="fp-zone-link is-live" href="${escapeHtml(gm)}" target="_blank" rel="noopener noreferrer">🗺️ Google 評論</a>
              <a class="fp-zone-link" href="${escapeHtml(ig)}" target="_blank" rel="noopener noreferrer">📷 IG 實拍</a>
              <a class="fp-zone-link" href="${escapeHtml(naver)}" target="_blank" rel="noopener noreferrer">🇰🇷 Naver</a>
              <a class="fp-zone-link" href="${escapeHtml(tabelog)}" target="_blank" rel="noopener noreferrer">🇯🇵 Tabelog</a>
            </div>
          </article>
        `;
      }).join('');
    }

    _updateFavoriteShopsInPlace() {
      const grid = document.getElementById('fpFavShopsGrid');
      const cntEl = document.getElementById('fpFavShopsCount');
      const clrBtn = document.getElementById('fpShopSearchClear');
      const allShops = Array.isArray(this.intel?.favoriteShops) ? this.intel.favoriteShops : [];
      const filtered = this._getFilteredFavoriteShops();
      if (grid) grid.innerHTML = this._renderFavoriteShopCardsHtml(filtered);
      if (cntEl) cntEl.textContent = `顯示 ${filtered.length} / ${allShops.length} 間名店`;
      if (clrBtn) clrBtn.hidden = !String(this.shopQuery || '').trim();
    }

    _renderFoodView() {
      const container = document.getElementById('fpSubView_food');
      if (!container) return;
      const allShops = Array.isArray(this.intel?.favoriteShops) ? this.intel.favoriteShops : [];
      const filteredShops = this._getFilteredFavoriteShops();
      const countByCat = (cat) => allShops.filter((s) => {
        if (this.foodRegion === 'north' && s.region !== 'north') return false;
        if (this.foodRegion === 'central_south' && s.region === 'north') return false;
        if (this.foodCountry !== 'all' && !(s.countries || []).includes(this.foodCountry)) return false;
        return cat === 'all' || s.category === cat;
      }).length;

      const shopCatTabs = [
        { id: 'all', label: `🌐 全部名店 (${countByCat('all')})` },
        { id: 'cafe', label: `☕ 冠軍與老宅咖啡廳 (${countByCat('cafe')})` },
        { id: 'tea', label: `🍵 台灣茶樓與百年茶行 (${countByCat('tea')})` },
        { id: 'select', label: `🛍️ 文創選物特色店 (${countByCat('select')})` },
        { id: 'bakery', label: `🥐 排隊甜點冰品伴手禮 (${countByCat('bakery')})` }
      ];

      const zones = (this.intel.foodZones || []).filter((z) => {
        if (this.foodRegion === 'north' && z.region !== 'north') return false;
        if (this.foodRegion === 'central_south' && z.region === 'north') return false;
        if (this.foodCountry !== 'all' && !(z.countries || []).includes(this.foodCountry)) return false;
        return true;
      });
      const countryLangMap = { JP: ['ja'], KR: ['ko'], HK: ['zh'], US: ['en', 'eu'], SEA: ['th', 'vi', 'id', 'en'] };
      const allFoodPosts = this.posts
        .filter((p) => p.category === 'food')
        .sort((a, b) => b.timestampMs - a.timestampMs);
      const foodPosts = allFoodPosts.filter((p) => {
        if (this.foodRegion === 'north' && p.spots.length > 0 && !p.spots.some((s) => s.region === 'north')) return false;
        if (this.foodRegion === 'central_south' && !p.spots.some((s) => s.region === 'central' || s.region === 'south')) return false;
        if (this.foodCountry !== 'all') {
          const allowed = countryLangMap[this.foodCountry] || [];
          const hitLang = allowed.includes(p.langGroup);
          const hitForum = (this.foodCountry === 'HK' && p.forumCountry === 'HK') ||
            (this.foodCountry === 'SEA' && ['TH', 'VN', 'SGMY', 'IDPH'].includes(p.forumCountry));
          if (!hitLang && !hitForum) return false;
        }
        return true;
      });
      const displayedFoodPosts = foodPosts.length > 0 ? foodPosts : allFoodPosts;
      const foodFilterNotice = foodPosts.length === 0 && (this.foodRegion !== 'all' || this.foodCountry !== 'all')
        ? '（此篩選條件暫無精準相符貼文，以下顯示全台最新飲食動態）'
        : '';

      const cOpts = [
        { id: 'all', label: '🌐 全部國家口味' },
        { id: 'JP', label: '🇯🇵 日本最愛' },
        { id: 'KR', label: '🇰🇷 韓國最愛' },
        { id: 'HK', label: '🇭🇰 港澳最愛' },
        { id: 'US', label: '🇺🇸 歐美最愛' },
        { id: 'SEA', label: '🇹🇭🇸🇬 東南亞最愛' }
      ];

      container.innerHTML = `
        <div class="fp-subview-banner">
          <div class="fp-subview-banner-top">
            <div>
              <div class="fp-subview-heading">☕ 外國人最愛咖啡廳、特色名店直達榜（${allShops.length} 間真實店名）× 12 大美食夜市</div>
              <div class="fp-subview-desc">直接列出外國自由行與在台外僑最常朝聖的<strong>冠軍咖啡館、昭和老宅咖啡、景觀茶樓、百年茶行、文創選物店與排隊甜點名店精準店名</strong>，附必點清單、最近車站步行時間、站內即時點名與 Google／IG／Naver／Tabelog 直達評論。</div>
            </div>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">📍 地區篩選</span>
            <div class="fp-pill-strip">
              <button type="button" class="fp-pill fp-focusable ${this.foodRegion === 'all' ? 'active' : ''}" tabindex="0" data-fp-action="food-region" data-val="all">全台灣</button>
              <button type="button" class="fp-pill fp-focusable ${this.foodRegion === 'north' ? 'active' : ''}" tabindex="0" data-fp-action="food-region" data-val="north">北部（台北／新北九份）</button>
              <button type="button" class="fp-pill fp-focusable ${this.foodRegion === 'central_south' ? 'active' : ''}" tabindex="0" data-fp-action="food-region" data-val="central_south">中南部（台中／台南／高雄）</button>
            </div>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">🌏 客源偏好</span>
            <div class="fp-pill-strip">
              ${cOpts.map((c) => `
                <button type="button" class="fp-pill fp-focusable ${this.foodCountry === c.id ? 'active' : ''}" tabindex="0"
                  data-fp-action="food-country" data-val="${c.id}">${escapeHtml(c.label)}</button>
              `).join('')}
            </div>
          </div>
        </div>

        <!-- 全新區塊：外國人最愛咖啡廳 ＆ 特色名店（直接店名） -->
        <div class="fp-subview-banner" id="fpFavShopsSection" style="margin-bottom:12px;">
          <div class="fp-subview-banner-top">
            <div>
              <div class="fp-feed-title">☕ 外國人最愛台灣咖啡廳 ＆ 特色名店清單（直接店名）</div>
              <div class="fp-panel-sub">自動掃描本輪真實貼文置頂「🔥 本輪點名」名店；支援即時搜尋店名、必買品項或捷運站</div>
            </div>
            <span class="fp-feed-count-badge" id="fpFavShopsCount">顯示 ${filteredShops.length} / ${allShops.length} 間名店</span>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">🏷️ 名店類型</span>
            <div class="fp-pill-strip">
              ${shopCatTabs.map((ct) => `
                <button type="button" class="fp-pill fp-focusable ${this.shopCategory === ct.id ? 'active' : ''}" tabindex="0"
                  data-fp-action="shop-category" data-val="${ct.id}">${escapeHtml(ct.label)}</button>
              `).join('')}
            </div>
          </div>
          <div class="fp-shop-search-wrap">
            <span class="fp-search-icon" aria-hidden="true">🔍</span>
            <input type="search" id="fpShopSearchInput" class="fp-search-input fp-focusable" tabindex="0"
              value="${escapeHtml(this.shopQuery || '')}"
              placeholder="搜尋店名／品項／捷運站（例：興波、茄芷袋、甜滿、阿妹）"
              aria-label="搜尋外國人最愛咖啡廳與特色店名" />
            <button type="button" id="fpShopSearchClear" class="fp-search-clear fp-focusable" tabindex="0"
              data-fp-action="shop-clear-search" aria-label="清除名店搜尋" ${this.shopQuery ? '' : 'hidden'}>&times;</button>
          </div>
        </div>
        <section class="fp-shop-grid" id="fpFavShopsGrid" style="margin-bottom:22px;">
          ${this._renderFavoriteShopCardsHtml(filteredShops)}
        </section>

        <div class="fp-section-heading-row">
          <div class="fp-feed-title">🏮 全台 12 大外國人熱門美食商圈與夜市聚落</div>
          <div class="fp-panel-sub">涵蓋必吃清單、最近捷運步行時間與 4 國評論平台直達</div>
        </div>
        <section class="fp-zone-grid">
          ${zones.map((z) => {
            const gm = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(z.googleQuery || z.name)}`;
            const ig = `https://www.instagram.com/explore/tags/${encodeURIComponent(z.igTag || z.name)}/`;
            const naver = `https://search.naver.com/search.naver?query=${encodeURIComponent(z.naverQuery || z.name)}`;
            const tabelog = `https://www.google.com/search?q=${encodeURIComponent('site:tabelog.com ' + (z.tabelogQuery || z.name))}`;
            return `
              <article class="fp-zone-card">
                <div class="fp-zone-head">
                  <div>
                    <div class="fp-zone-name">🍜 ${escapeHtml(z.name)}</div>
                    <div class="fp-zone-sub">${escapeHtml(z.city)} ‧ 🚇 ${escapeHtml(z.station)}（步行約 ${z.walkMin} 分）</div>
                  </div>
                  ${z.liveMentions > 0 ? `<span class="fp-heat-badge is-hot">🔥 ${z.liveMentions} 則提及</span>` : `<span class="fp-heat-badge is-warm">${(z.flags || []).slice(0, 3).join(' ')}</span>`}
                </div>
                <div class="fp-zone-tags">
                  ${(z.mustEat || []).map((m) => `<span class="fp-zone-tag is-food">🥢 ${escapeHtml(m)}</span>`).join('')}
                </div>
                <div class="fp-zone-meta">
                  <span>⏰ 尖峰：${escapeHtml(z.peakHours)}</span>
                  <span>主力：${(z.flags || []).join(' ')}</span>
                </div>
                <div class="fp-zone-links">
                  ${z.spotId ? `<button type="button" class="fp-zone-link fp-focusable" tabindex="0" data-fp-action="open-spot" data-spot-id="${escapeHtml(z.spotId)}">🔍 景點詳情＆4K</button>` : ''}
                  <a class="fp-zone-link" href="${escapeHtml(gm)}" target="_blank" rel="noopener noreferrer">🗺️ Google 評論</a>
                  <a class="fp-zone-link" href="${escapeHtml(ig)}" target="_blank" rel="noopener noreferrer">📷 IG</a>
                  <a class="fp-zone-link" href="${escapeHtml(naver)}" target="_blank" rel="noopener noreferrer">🇰🇷 Naver</a>
                  <a class="fp-zone-link" href="${escapeHtml(tabelog)}" target="_blank" rel="noopener noreferrer">🇯🇵 Tabelog</a>
                </div>
              </article>
            `;
          }).join('')}
        </section>

        <div class="fp-section-heading-row">
          <div class="fp-feed-title">📸 最新外國人在台飲食實拍與評論（依最新時間排序 ‧ ${displayedFoodPosts.length} 則）</div>
          <div class="fp-panel-sub">${escapeHtml(foodFilterNotice || '上方區域／客源篩選已同步聯動本區動態牆')}</div>
        </div>
        <div class="fp-feed-grid">
          ${displayedFoodPosts.length > 0
            ? displayedFoodPosts.slice(0, 18).map((p) => this._renderPostCardHtml(p)).join('')
            : '<div class="fp-honest-note">目前公開動態牆尚無分類為飲食之近期貼文，請點擊「🔄 即時更新」或開啟上方 Google 地圖／IG 美食評論。</div>'
          }
        </div>
      `;
    }

    /* ---------------- 子分頁 5：在台住宿＆六大訂房網實評中心 ---------------- */
    _getFilteredHotelShowcase() {
      const allHotels = Array.isArray(this.intel?.hotelShowcase) ? this.intel.hotelShowcase : [];
      const q = String(this.hotelQuery || '').trim().toLowerCase();
      return allHotels
        .filter((h) => {
          if (this.stayRegion === 'north' && h.region !== 'north') return false;
          if (this.stayRegion === 'central_south' && h.region === 'north') return false;
          if (this.stayCountry !== 'all' && !(h.countries || []).includes(this.stayCountry)) return false;
          if (this.hotelTier !== 'all' && h.tier !== this.hotelTier) return false;
          if (q) {
            const hay = `${h.name} ${h.enName} ${h.city} ${h.address} ${h.station} ${h.whyForeignersLove} ${(h.praisePoints || []).join(' ')} ${(h.keywords || []).join(' ')}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        })
        .sort((a, b) => (Number(b.liveMentions || 0) - Number(a.liveMentions || 0)));
    }

    _renderHotelShowcaseCardsHtml(hotels) {
      if (!hotels || hotels.length === 0) {
        return `<div class="fp-honest-note" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
          <span>找不到符合條件的飯店，請清除搜尋關鍵字或切換上方類型／國籍篩選。</span>
          <button type="button" class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" data-fp-action="reset-stay-filters">🔄 重設全部住宿篩選</button>
        </div>`;
      }
      return hotels.map((h) => {
        const ota = h.otaLinks || {};
        const cleanName = String(h.name || '').replace(/（.*?）/g, '').trim();
        const ag = sanitizeHttpUrl(ota.agoda || `https://www.google.com/search?q=${encodeURIComponent('site:agoda.com/zh-tw ' + (h.enName || cleanName))}`);
        const ez = sanitizeHttpUrl(ota.eztravel || `https://www.google.com/search?q=${encodeURIComponent('site:hotel.eztravel.com.tw ' + cleanName)}`);
        const bk = sanitizeHttpUrl(ota.booking || `https://www.booking.com/searchresults.zh-tw.html?ss=${encodeURIComponent(h.enName || cleanName)}`);
        const tp = sanitizeHttpUrl(ota.trip || `https://tw.trip.com/hotels/list?keyword=${encodeURIComponent(cleanName + ' ' + h.city)}`);
        const gm = sanitizeHttpUrl(ota.googleMaps || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(cleanName + ' ' + h.city)}`);
        const liveCnt = Number(h.liveMentions || 0);
        return `
          <article class="fp-hotel-card">
            <div class="fp-shop-head">
              <div style="min-width:0;flex:1;">
                <div class="fp-shop-name is-clickable fp-focusable" tabindex="0" role="button" data-fp-action="open-hotel-detail" data-hotel-id="${escapeHtml(h.id)}" title="點擊展開優缺點避雷、選房秘訣與六大訂房網">${escapeHtml(h.name)}</div>
                <div class="fp-shop-en">${escapeHtml(h.enName || '')}</div>
              </div>
              <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex-shrink:0;">
                <span class="fp-zone-tag is-stay">${escapeHtml(h.tierLabel || '精選旅宿')}</span>
                ${liveCnt > 0
                  ? `<button type="button" class="fp-heat-badge is-hot fp-focusable" tabindex="0" data-fp-action="open-hotel-detail" data-hotel-id="${escapeHtml(h.id)}">🔥 本輪點名 ${liveCnt} 則 →</button>`
                  : `<span class="fp-shop-flags">${escapeHtml((h.flags || []).join(' '))}</span>`}
              </div>
            </div>
            <div class="fp-hotel-score-row">
              <span class="fp-hotel-rating">⭐ ${escapeHtml(h.ratingBenchmark || '')}</span>
              <span class="fp-hotel-price">💰 ${escapeHtml(h.priceRangeTwd || '')}</span>
            </div>
            <div class="fp-shop-loc">📍 ${escapeHtml(h.city)} ‧ ${escapeHtml(h.address)}</div>
            <div class="fp-shop-loc">🚇 ${escapeHtml(h.station)}</div>
            <div class="fp-shop-why">${escapeHtml(h.whyForeignersLove)}</div>
            ${h.praisePoints && h.praisePoints[0] ? `<div class="fp-hotel-quick-pro">✅ ${escapeHtml(h.praisePoints[0])}</div>` : ''}
            ${h.watchoutPoints && h.watchoutPoints[0] ? `<div class="fp-hotel-quick-con">⚠️ ${escapeHtml(h.watchoutPoints[0])}</div>` : ''}
            <div class="fp-zone-links">
              <button type="button" class="fp-zone-link is-detail-btn fp-focusable" tabindex="0" data-fp-action="open-hotel-detail" data-hotel-id="${escapeHtml(h.id)}">🔎 優缺點＆選房秘訣</button>
              <a class="fp-zone-link is-live" href="${escapeHtml(ag)}" target="_blank" rel="noopener noreferrer">🛎️ Agoda</a>
              <a class="fp-zone-link is-live" href="${escapeHtml(ez)}" target="_blank" rel="noopener noreferrer">✈️ 易遊網</a>
              <a class="fp-zone-link" href="${escapeHtml(bk)}" target="_blank" rel="noopener noreferrer">🛏️ Booking</a>
              <a class="fp-zone-link" href="${escapeHtml(tp)}" target="_blank" rel="noopener noreferrer">🧳 Trip.com</a>
              <a class="fp-zone-link" href="${escapeHtml(gm)}" target="_blank" rel="noopener noreferrer">🗺️ Google</a>
            </div>
          </article>
        `;
      }).join('');
    }

    _updateHotelShowcaseInPlace() {
      const grid = document.getElementById('fpHotelShowcaseGrid');
      const cntEl = document.getElementById('fpHotelShowcaseCount');
      const clrBtn = document.getElementById('fpHotelSearchClear');
      const allHotels = Array.isArray(this.intel?.hotelShowcase) ? this.intel.hotelShowcase : [];
      const filtered = this._getFilteredHotelShowcase();
      if (grid) grid.innerHTML = this._renderHotelShowcaseCardsHtml(filtered);
      if (cntEl) cntEl.textContent = `顯示 ${filtered.length} / ${allHotels.length} 間指標旅宿`;
      if (clrBtn) clrBtn.hidden = !String(this.hotelQuery || '').trim();
    }

    _renderStayView() {
      const container = document.getElementById('fpSubView_stay');
      if (!container) return;
      const zones = (this.intel.stayZones || []).filter((z) => {
        if (this.stayRegion === 'north' && z.region !== 'north') return false;
        if (this.stayRegion === 'central_south' && z.region === 'north') return false;
        if (this.stayCountry !== 'all' && !(z.countries || []).includes(this.stayCountry)) return false;
        return true;
      });

      const allHotels = Array.isArray(this.intel?.hotelShowcase) ? this.intel.hotelShowcase : [];
      const baseScopeHotels = allHotels.filter((h) => {
        if (this.stayRegion === 'north' && h.region !== 'north') return false;
        if (this.stayRegion === 'central_south' && h.region === 'north') return false;
        if (this.stayCountry !== 'all' && !(h.countries || []).includes(this.stayCountry)) return false;
        return true;
      });
      const filteredHotels = this._getFilteredHotelShowcase();
      const otaPulse = this.intel?.otaReviewPulse || null;

      const stayLangMap = { JP: ['ja'], KR: ['ko'], HK: ['zh'], US: ['en', 'eu'], SEA: ['th', 'vi', 'id', 'en'] };
      const allStayPosts = this.posts
        .filter((p) => p.category === 'stay' || p.otaPlatform || p.forumCountry === 'OTA_STAY')
        .sort((a, b) => b.timestampMs - a.timestampMs);

      const otaMatchFn = (p, key) => {
        const hay = `${p.otaPlatform || ''} ${p.platformLabel || ''} ${p.forumSite || ''} ${p.title || ''} ${p.text || ''}`;
        if (key === 'agoda') return /agoda|아고다/i.test(hay);
        if (key === 'eztravel') return /易遊網|eztravel/i.test(hay);
        if (key === 'booking') return /booking\.com|國際訂房評測|flyertalk/i.test(hay);
        if (key === 'trip') return /trip\.com|港客宿評|runhotel/i.test(hay);
        if (key === 'rakuten') return /楽天|樂天|note\.com.*ホテル|台北飯店實住|台灣飯店實評|naver.*宿評|tistory.*宿評/i.test(hay);
        return true;
      };

      const regionCountryStayPosts = allStayPosts.filter((p) => {
        if (this.stayRegion === 'north' && p.spots.length > 0 && !p.spots.some((s) => s.region === 'north')) return false;
        if (this.stayRegion === 'central_south' && !p.spots.some((s) => s.region === 'central' || s.region === 'south')) return false;
        if (this.stayCountry !== 'all') {
          const allowed = stayLangMap[this.stayCountry] || [];
          const hitLang = allowed.includes(p.langGroup);
          const hitForum = (this.stayCountry === 'HK' && p.forumCountry === 'HK') ||
            (this.stayCountry === 'SEA' && ['TH', 'VN', 'SGMY', 'IDPH'].includes(p.forumCountry));
          if (!hitLang && !hitForum) return false;
        }
        return true;
      });

      const stayPosts = this.stayOtaFilter === 'all'
        ? regionCountryStayPosts
        : regionCountryStayPosts.filter((p) => otaMatchFn(p, this.stayOtaFilter));

      const hasActiveStayFilter = this.stayRegion !== 'all' || this.stayCountry !== 'all' || this.stayOtaFilter !== 'all';
      const displayedStayPosts = stayPosts.length > 0 ? stayPosts : allStayPosts;

      const staySuggestChips = [];
      (this.intel.searchDemand.googleSuggest || []).forEach((g) => {
        (g.items || []).filter((it) => it.category === 'stay').slice(0, 3).forEach((it) => {
          staySuggestChips.push({ flag: g.flag, term: it.term, zh: it.zh });
        });
      });

      const cOpts = [
        { id: 'all', label: '🌐 全部客源國' },
        { id: 'JP', label: '🇯🇵 日本房客' },
        { id: 'KR', label: '🇰🇷 韓國房客' },
        { id: 'HK', label: '🇭🇰 港澳房客' },
        { id: 'US', label: '🇺🇸 歐美房客' },
        { id: 'SEA', label: '🇹🇭🇸🇬 東南亞房客' }
      ];

      const countTier = (tid) => tid === 'all' ? baseScopeHotels.length : baseScopeHotels.filter((h) => h.tier === tid).length;
      const tierOpts = [
        { id: 'all', label: `🏨 全部 (${countTier('all')})` },
        { id: 'jp_chain', label: `🇯🇵 日系連鎖 (${countTier('jp_chain')})` },
        { id: 'luxury', label: `👑 奢華五星 (${countTier('luxury')})` },
        { id: 'boutique', label: `🎨 設計旅店 (${countTier('boutique')})` },
        { id: 'value_biz', label: `💰 高 CP 商旅 (${countTier('value_biz')})` },
        { id: 'onsen', label: `♨️ 溫泉名宿 (${countTier('onsen')})` },
        { id: 'hostel', label: `🎒 頂尖青旅 (${countTier('hostel')})` }
      ];

      container.innerHTML = `
        <div class="fp-subview-banner">
          <div class="fp-subview-banner-top">
            <div>
              <div class="fp-subview-heading">🏨 外國人在台住宿 ＆ 六大訂房網即時實評中心（${allHotels.length > 0 ? `TOP ${allHotels.length} 真實飯店` : '12 大住宿熱區'} × Agoda × 易遊網 × Booking × Trip.com）</div>
              <div class="fp-subview-desc">整合 Agoda、易遊網 ezTravel、Booking.com、Trip.com、日本樂天旅遊、Naver／Tistory 與 note.com 實住開箱，提供外國人最愛入住的真實飯店優缺點避雷、選房秘訣、機場交通與最新外籍住客評論（點擊任一飯店或評論即可展開最完整細節）。</div>
            </div>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">📍 區域篩選</span>
            <div class="fp-pill-strip">
              <button type="button" class="fp-pill fp-focusable ${this.stayRegion === 'all' ? 'active' : ''}" tabindex="0" data-fp-action="stay-region" data-val="all">全台灣 (12 區${allHotels.length > 0 ? ` ‧ ${allHotels.length} 飯店` : ''})</button>
              <button type="button" class="fp-pill fp-focusable ${this.stayRegion === 'north' ? 'active' : ''}" tabindex="0" data-fp-action="stay-region" data-val="north">北部 9 大住宿熱區</button>
              <button type="button" class="fp-pill fp-focusable ${this.stayRegion === 'central_south' ? 'active' : ''}" tabindex="0" data-fp-action="stay-region" data-val="central_south">台中／台南／高雄</button>
            </div>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">🌏 房客國籍</span>
            <div class="fp-pill-strip">
              ${cOpts.map((c) => `
                <button type="button" class="fp-pill fp-focusable ${this.stayCountry === c.id ? 'active' : ''}" tabindex="0"
                  data-fp-action="stay-country" data-val="${c.id}">${escapeHtml(c.label)}</button>
              `).join('')}
            </div>
          </div>
        </div>

        ${otaPulse && Array.isArray(otaPulse.platforms) ? `
          <section class="fp-panel" style="padding:14px 16px;margin-bottom:16px;" aria-label="六大訂房與住宿評論網即時追蹤">
            <div class="fp-panel-header" style="padding:0 0 10px 0;border:none;">
              <div>
                <div class="fp-panel-title">🛎️ 六大住宿訂房網即時情報與實評直達（Agoda ‧ 易遊網 ezTravel ‧ Booking ‧ Trip.com ‧ 樂天／日韓 ‧ 全部宿評）</div>
                <div class="fp-panel-sub">當前條件共計 ${regionCountryStayPosts.length} 則真實住宿實評 ‧ 點擊「🔎 看站內實評」立即鎖定該平台動態，或一鍵直連官網查最新房價與評論</div>
              </div>
            </div>
            <div class="fp-ota-platform-grid">
              ${otaPulse.platforms.map((pf) => {
                const safeUrl = sanitizeHttpUrl(pf.url);
                const isAct = this.stayOtaFilter === pf.id;
                const liveMatchedCnt = pf.id === 'google'
                  ? regionCountryStayPosts.length
                  : regionCountryStayPosts.filter((p) => otaMatchFn(p, pf.id)).length;
                const displayName = pf.id === 'google' ? 'Google 實拍＆全部住宿彙整' : pf.name;
                return `
                  <article class="fp-ota-platform-card ${isAct ? 'is-active' : ''}">
                    <div class="fp-ota-pf-head">
                      <span class="fp-ota-pf-name">${escapeHtml(pf.icon)} ${escapeHtml(displayName)}</span>
                      <span class="fp-feed-count-badge">${liveMatchedCnt} 則動態</span>
                    </div>
                    <div class="fp-ota-pf-desc">${escapeHtml(pf.strength)}</div>
                    <div class="fp-zone-links" style="margin-top:8px;">
                      <button type="button" class="fp-zone-link ${isAct ? 'is-detail-btn' : ''} fp-focusable" tabindex="0" data-fp-action="stay-ota-filter" data-val="${escapeHtml(pf.id)}">${isAct ? '✓ 篩選中（點此取消）' : '🔎 看站內實評'}</button>
                      ${safeUrl ? `<a class="fp-zone-link is-live" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">↗ 官網最新房價評論</a>` : ''}
                    </div>
                  </article>
                `;
              }).join('')}
            </div>
            <div class="fp-honest-note" style="margin-top:10px;font-size:0.74rem;">ℹ️ ${escapeHtml(otaPulse.honestNote || '')}</div>
          </section>
        ` : ''}

        ${allHotels.length > 0 ? `
          <section class="fp-panel" id="fpHotelShowcaseSection" style="padding:14px 16px;margin-bottom:16px;" aria-label="外國人最愛台灣 TOP 24 指標飯店實評庫">
            <div class="fp-panel-header" style="padding:0 0 10px 0;border:none;flex-wrap:wrap;gap:8px;">
              <div>
                <div class="fp-panel-title">🏆 外國人最愛入住台灣 TOP ${allHotels.length} 飯店＆設計旅店＆青旅（直接真店名 ‧ 點擊看最細節）</div>
                <div class="fp-panel-sub">涵蓋西門日系新開幕、台北車站地下直達、中山頂級五星、信義 101 景觀、北投原湯名宿與中南部頂尖設計旅店</div>
              </div>
              <span class="fp-feed-count-badge" id="fpHotelShowcaseCount">顯示 ${filteredHotels.length} / ${allHotels.length} 間指標旅宿</span>
            </div>

            <div class="fp-shop-controls">
              <div class="fp-shop-search-wrap fp-search-box">
                <span class="fp-search-icon" aria-hidden="true">🔍</span>
                <input type="search" id="fpHotelSearchInput" class="fp-search-input fp-focusable" tabindex="0"
                  value="${escapeHtml(this.hotelQuery)}"
                  placeholder="搜尋飯店名、捷運站或特色（如相鐵、晶華、浴缸）..."
                  aria-label="搜尋外國人最愛台灣飯店" />
                <button type="button" id="fpHotelSearchClear" class="fp-search-clear fp-focusable" tabindex="0" data-fp-action="hotel-clear-search" aria-label="清除飯店搜尋" ${this.hotelQuery ? '' : 'hidden'}>&times;</button>
              </div>
              <div class="fp-pill-strip" style="margin-top:8px;">
                ${tierOpts.map((t) => `
                  <button type="button" class="fp-pill fp-focusable ${this.hotelTier === t.id ? 'active' : ''}" tabindex="0"
                    data-fp-action="hotel-tier" data-val="${escapeHtml(t.id)}">${escapeHtml(t.label)}</button>
                `).join('')}
              </div>
            </div>

            <div class="fp-shop-grid" id="fpHotelShowcaseGrid" style="margin-top:12px;">
              ${this._renderHotelShowcaseCardsHtml(filteredHotels)}
            </div>
          </section>
        ` : `
          <section class="fp-panel" style="padding:14px 16px;margin-bottom:16px;">
            <div class="fp-honest-note" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
              <span>📡 正在等待即時快照同步 TOP 24 外籍最愛飯店與六大訂房網資料，您可先瀏覽下方 12 大住宿熱區或點擊重新同步。</span>
              <button type="button" class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" data-fp-action="refresh">🔄 立即重新載入</button>
            </div>
          </section>
        `}

        ${staySuggestChips.length > 0 ? `
          <section class="fp-panel" style="padding:13px 16px;margin-bottom:16px;">
            <div class="fp-panel-title" style="margin-bottom:8px;">🔍 各國旅客此刻在 Google 搜尋的台灣住宿熱詞</div>
            <div class="fp-suggest-chips">
              ${staySuggestChips.map((sc) => `
                <button type="button" class="fp-suggest-chip-btn fp-focusable" tabindex="0" data-fp-action="search-term-jump" data-term="${escapeHtml(sc.term)}" data-zh="${escapeHtml(sc.zh || '')}" data-cat="stay">
                  <span>${escapeHtml(sc.flag)} ${escapeHtml(sc.term)}</span>
                  ${sc.zh ? `<span class="fp-suggest-chip-zh">(${escapeHtml(sc.zh)})</span>` : ''}
                </button>
              `).join('')}
            </div>
          </section>
        ` : ''}

        <div class="fp-section-heading-row">
          <div class="fp-feed-title">🗺️ 全台 12 大外籍自由行住宿熱區（點擊展開本區精選飯店與交通詳情）</div>
          <div class="fp-panel-sub">整合桃園機場聯外耗時、最近軌道車站與五大訂房網直連</div>
        </div>
        <section class="fp-zone-grid">
          ${zones.map((z) => {
            const zoneKw = z.name.split('／')[0];
            const gm = sanitizeHttpUrl(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(z.googleQuery || z.name)}`);
            const bk = sanitizeHttpUrl(`https://www.booking.com/searchresults.zh-tw.html?ss=${encodeURIComponent(z.bookingQuery || z.name)}`);
            const ag = sanitizeHttpUrl(`https://www.google.com/search?q=${encodeURIComponent('site:agoda.com/zh-tw ' + (z.bookingQuery || zoneKw))}`);
            const ez = sanitizeHttpUrl(`https://www.google.com/search?q=${encodeURIComponent('site:hotel.eztravel.com.tw ' + zoneKw + ' ' + z.city)}`);
            const tp = sanitizeHttpUrl(`https://tw.trip.com/hotels/list?keyword=${encodeURIComponent(zoneKw + ' ' + z.city)}`);
            const zHotelCnt = allHotels.filter((h) => h.zoneId === z.id).length;
            return `
              <article class="fp-zone-card">
                <div class="fp-zone-head">
                  <div>
                    <div class="fp-zone-name is-clickable fp-focusable" tabindex="0" role="button" data-fp-action="open-stay-zone-detail" data-zone-id="${escapeHtml(z.id)}">🏨 ${escapeHtml(z.name)}</div>
                    <div class="fp-zone-sub">${escapeHtml(z.city)} ‧ ${escapeHtml(z.priceTier)}${zHotelCnt > 0 ? ` ‧ 收錄 ${zHotelCnt} 間代表飯店` : ''}</div>
                  </div>
                  <span class="fp-heat-badge is-warm">${escapeHtml((z.flags || []).slice(0, 4).join(' '))}</span>
                </div>
                <div class="fp-zone-tags">
                  ${(z.highlights || []).map((h) => `<span class="fp-zone-tag is-stay">✨ ${escapeHtml(h)}</span>`).join('')}
                </div>
                <div class="fp-zone-meta">
                  <span>✈️ 機場交通：${escapeHtml(z.airportTime)}</span>
                  <span>🚇 ${escapeHtml(z.station)}</span>
                </div>
                <div class="fp-zone-links">
                  <button type="button" class="fp-zone-link is-detail-btn fp-focusable" tabindex="0" data-fp-action="open-stay-zone-detail" data-zone-id="${escapeHtml(z.id)}">🔎 本區飯店＆詳情</button>
                  ${z.spotId ? `<button type="button" class="fp-zone-link fp-focusable" tabindex="0" data-fp-action="open-spot" data-spot-id="${escapeHtml(z.spotId)}">📍 周邊景點</button>` : ''}
                  <a class="fp-zone-link is-live" href="${escapeHtml(ag)}" target="_blank" rel="noopener noreferrer">🛎️ Agoda</a>
                  <a class="fp-zone-link is-live" href="${escapeHtml(ez)}" target="_blank" rel="noopener noreferrer">✈️ 易遊網</a>
                  <a class="fp-zone-link" href="${escapeHtml(bk)}" target="_blank" rel="noopener noreferrer">🛏️ Booking</a>
                  <a class="fp-zone-link" href="${escapeHtml(tp)}" target="_blank" rel="noopener noreferrer">🧳 Trip.com</a>
                  <a class="fp-zone-link" href="${escapeHtml(gm)}" target="_blank" rel="noopener noreferrer">🗺️ Google</a>
                </div>
              </article>
            `;
          }).join('')}
        </section>

        <div class="fp-section-heading-row" id="fpStayReviewsSection">
          <div class="fp-feed-title">📸 最新外國人在台住宿評論 ＆ 訂房網實評動態（依最新時間排序 ‧ ${stayPosts.length > 0 ? stayPosts.length : displayedStayPosts.length} 則）</div>
          <div class="fp-panel-sub">涵蓋 Agoda／易遊網／Booking／Trip.com／Naver／note.com 台北飯店實住與溫泉民宿開箱，點擊任一卡片可看最完整細節</div>
        </div>
        ${stayPosts.length === 0 && hasActiveStayFilter ? `
          <div class="fp-active-filter-bar" style="margin-bottom:12px;">
            <span>⚠️ 目前篩選條件下暫無精準相符貼文，以下改為推薦全台最新 ${displayedStayPosts.length} 則住宿與訂房網實評：</span>
            <button type="button" class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" data-fp-action="reset-stay-filters">🔄 清除全部住宿篩選</button>
          </div>
        ` : (hasActiveStayFilter ? `
          <div class="fp-active-filter-bar" style="margin-bottom:12px;">
            <span>🎯 已套用住宿篩選（共 ${stayPosts.length} 則符合）</span>
            <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="reset-stay-filters">✕ 清除住宿篩選</button>
          </div>
        ` : '')}
        <div class="fp-feed-grid">
          ${displayedStayPosts.length > 0
            ? displayedStayPosts.slice(0, 18).map((p) => this._renderPostCardHtml(p)).join('')
            : '<div class="fp-honest-note">近期公開社群中明確提及住宿的貼文較少，您可直接點擊上方 24 間飯店或 12 大熱區的 Agoda／易遊網／Booking／Trip.com／Google 連結檢視最新外國住客評價。</div>'
          }
        </div>
      `;
    }

    /* ---------------- 子分頁 6：網路即時搜尋需求、8 語維基流量與 12 國連假湧台預警 ---------------- */
    _renderDemandView() {
      const container = document.getElementById('fpSubView_demand');
      if (!container) return;
      const sd = this.intel.searchDemand;
      const groups = (sd.googleSuggest || []).filter((g) => this.demandCountry === 'all' || g.code === this.demandCountry);
      const wikiList = sd.wikiTrends || [];
      const holidays = Array.isArray(sd.upcomingHolidays) ? sd.upcomingHolidays : [];
      const forecastRows = this.intel.nowAndNext.forecastRows || [];

      const cTabs = [
        { id: 'all', label: `🌐 ${(sd.googleSuggest || []).length || 8} 國並列` },
        { id: 'JP', label: '🇯🇵 日本' },
        { id: 'KR', label: '🇰🇷 韓國' },
        { id: 'HK', label: '🇭🇰 香港' },
        { id: 'US', label: '🇺🇸 歐美英語圈' },
        { id: 'SG', label: '🇸🇬 新加坡／新馬' },
        { id: 'TH', label: '🇹🇭 泰國' },
        { id: 'VN', label: '🇻🇳 越南' },
        { id: 'ID', label: '🇮🇩 印尼' }
      ];
      const catTabs = [
        { id: 'all', label: '全部意圖' },
        { id: 'scenic', label: '📍 旅遊景點' },
        { id: 'food', label: '🍜 在台飲食' },
        { id: 'stay', label: '🏨 住宿飯店' }
      ];

      container.innerHTML = `
        <div class="fp-subview-banner">
          <div class="fp-subview-banner-top">
            <div>
              <div class="fp-subview-heading">🔮 全球 8 大市場即時搜尋需求 × 8 語維基流量 × 12 國連假湧台預警</div>
              <div class="fp-subview-desc">整合 <strong>8 大客源市場 Google 即時搜尋熱詞</strong>、<strong>8 語維基百科 14 大台灣地標近 7 日成長率</strong> 與 <strong>Nager.Date 12 國未來 60 天國定連假雷達</strong>，從「現在正在查」一路掌握到「下個月誰要放連假來台灣」。</div>
            </div>
            <span class="fp-status-pill ${sd.suggestIsLive || wikiList.length > 0 ? 'is-on' : 'is-off'}">${sd.suggestIsLive ? '● 8 國熱詞 ‧ 8 語維基 ‧ 12 國連假已同步' : '● 維基 7 日真實流量已同步'}</span>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">🌏 客源市場</span>
            <div class="fp-pill-strip">
              ${cTabs.map((t) => `
                <button type="button" class="fp-pill fp-focusable ${this.demandCountry === t.id ? 'active' : ''}" tabindex="0"
                  data-fp-action="demand-country" data-val="${t.id}">${escapeHtml(t.label)}</button>
              `).join('')}
            </div>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">🎯 搜尋意圖</span>
            <div class="fp-pill-strip">
              ${catTabs.map((t) => `
                <button type="button" class="fp-pill fp-focusable ${this.demandCategory === t.id ? 'active' : ''}" tabindex="0"
                  data-fp-action="demand-category" data-val="${t.id}">${escapeHtml(t.label)}</button>
              `).join('')}
            </div>
          </div>
        </div>

        ${holidays.length > 0 ? `
          <div class="fp-section-heading-row">
            <div class="fp-feed-title">🗓️ 全球 12 大客源國「未來 60 天國定連假湧台預警雷達」（Nager.Date 即時實測）</div>
            <div class="fp-panel-sub">提前掌握日／韓／港／星／菲／印／越與歐美澳即將到來的國定連假，預測下一波國際自由行客潮</div>
          </div>
          <section class="fp-holiday-grid" style="margin-bottom:18px;">
            ${holidays.slice(0, 12).map((h) => {
              const dayTxt = h.daysAway === 0 ? '🔥 今日放假中' : (h.daysAway === 1 ? '⚡ 明日放假' : `${h.daysAway} 天後`);
              const cls = h.impactLevel === 'high' ? 'is-high' : (h.impactLevel === 'medium' ? 'is-med' : 'is-watch');
              return `
                <article class="fp-holiday-card ${cls}">
                  <div class="fp-holiday-top">
                    <span class="fp-holiday-country">${escapeHtml(h.flag)} ${escapeHtml(h.countryName)} <small>(${escapeHtml(h.marketWeight || '')})</small></span>
                    <span class="fp-heat-badge is-${h.impactLevel === 'high' ? 'hot' : (h.impactLevel === 'medium' ? 'warm' : 'cool')}">${escapeHtml(dayTxt)}</span>
                  </div>
                  <div class="fp-holiday-name">${escapeHtml(h.localName || h.name)} ${h.name && h.localName && h.name !== h.localName ? `<small>(${escapeHtml(h.name)})</small>` : ''}</div>
                  <div class="fp-holiday-meta">
                    <span>📅 ${escapeHtml(h.date)}（${escapeHtml(h.dowLabel || '')}）</span>
                    ${h.isLongWeekend ? '<span class="fp-zone-tag is-food">3+ 日連休潛力</span>' : ''}
                  </div>
                  <div class="fp-holiday-spots">📍 該國主力赴台去向：${escapeHtml(h.favSpots || '台北101／九份／西門町')}</div>
                </article>
              `;
            }).join('')}
          </section>
        ` : ''}

        <div class="fp-section-heading-row">
          <div class="fp-feed-title">🔍 各國 Google 即時搜尋熱詞雷達（附繁中翻譯 ‧ ${groups.length} 市場）</div>
          <div class="fp-panel-sub">點擊任一熱詞可於站內搜尋相關動態或直接開啟 Google Trends 趨勢</div>
        </div>
        <section class="fp-demand-countries-grid ${groups.length === 1 ? 'is-single' : ''}">
          ${groups.map((g) => {
            const items = (g.items || []).filter((it) => this.demandCategory === 'all' || it.category === this.demandCategory);
            return `
              <article class="fp-country-radar-card">
                <div class="fp-country-radar-head">
                  <span>${escapeHtml(g.flag)} ${escapeHtml(g.label)}</span>
                  <span style="font-size:0.7rem;color:var(--text-muted);">${items.length} 詞</span>
                </div>
                <div class="fp-suggest-list">
                  ${items.length > 0 ? items.map((it) => {
                    const catMeta = CATEGORY_META[it.category] || CATEGORY_META.general;
                    const gTrendUrl = `https://trends.google.com/trends/explore?q=${encodeURIComponent(it.term)}`;
                    return `
                      <div class="fp-suggest-item">
                        <div class="fp-suggest-orig">${escapeHtml(it.term)}</div>
                        ${it.zh && it.zh !== it.term ? `<div class="fp-suggest-zh">🇹🇼 ${escapeHtml(it.zh)}</div>` : ''}
                        <div class="fp-suggest-actions">
                          <span class="fp-cat-badge ${catMeta.css}">${catMeta.icon} ${escapeHtml(catMeta.label)}</span>
                          <div style="display:flex;gap:5px;">
                            <button type="button" class="fp-zone-link fp-focusable" tabindex="0" data-fp-action="search-term-jump" data-term="${escapeHtml(it.term)}" data-zh="${escapeHtml(it.zh || '')}" data-cat="${escapeHtml(it.category || '')}">站內查</button>
                            <a class="fp-zone-link" href="${escapeHtml(gTrendUrl)}" target="_blank" rel="noopener noreferrer">📈 Trends</a>
                          </div>
                        </div>
                      </div>
                    `;
                  }).join('') : '<div style="font-size:0.76rem;color:var(--text-muted);">此意圖分類尚無熱詞</div>'}
                </div>
              </article>
            `;
          }).join('')}
        </section>

        <div class="fp-section-heading-row">
          <div class="fp-feed-title">📈 8 語維基百科近 7 日真實搜尋閱讀量 ＆ 飆升排行（英/日/韓/泰/越/印/法/德 ‧ ${wikiList.length} 地標）</div>
          <div class="fp-panel-sub">資料來源：Wikimedia Pageviews REST API 真實每日使用者瀏覽量（與前 7 日比較成長率）</div>
        </div>
        <section class="fp-wiki-trend-list" style="margin-bottom:18px;">
          ${wikiList.length > 0 ? wikiList.map((w, idx) => {
            const total = Math.max(1, w.views7d);
            const gCls = w.growthPct > 2 ? 'is-up' : (w.growthPct < -2 ? 'is-down' : 'is-flat');
            const gSign = w.growthPct > 0 ? '+' : '';
            const pct = (n) => Math.round(((n || 0) / total) * 100);
            const hasSpotMatch = TAIWAN_SPOTS_CATALOG.some((sp) => sp.name.includes(w.name) || w.name.includes(sp.name));
            const langParts = [
              w.byLang.ja ? `🇯🇵${w.byLang.ja}` : '',
              w.byLang.ko ? `🇰🇷${w.byLang.ko}` : '',
              w.byLang.en ? `🇺🇸${w.byLang.en}` : '',
              w.byLang.th ? `🇹🇭${w.byLang.th}` : '',
              w.byLang.vi ? `🇻🇳${w.byLang.vi}` : '',
              w.byLang.id ? `🇮🇩${w.byLang.id}` : '',
              w.byLang.fr ? `🇫🇷${w.byLang.fr}` : '',
              w.byLang.de ? `🇩🇪${w.byLang.de}` : ''
            ].filter(Boolean).join(' ');
            return `
              <article class="fp-wiki-trend-card ${hasSpotMatch ? 'is-clickable fp-focusable' : ''}" ${hasSpotMatch ? `tabindex="0" role="button" data-fp-action="open-spot-by-name" data-spot-name="${escapeHtml(w.name)}" title="點擊開啟景點深度資訊與 4K 實況"` : ''}>
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                  <div style="display:flex;align-items:center;gap:7px;">
                    <span class="fp-rank-num ${idx < 3 ? 'is-top' : ''}">${idx + 1}</span>
                    <strong style="font-size:0.9rem;color:var(--text-main);">${escapeHtml(w.name)}</strong>
                    <span class="fp-zone-tag">${escapeHtml((CATEGORY_META[w.category] && CATEGORY_META[w.category].label) || w.category)}</span>
                  </div>
                  <span class="fp-growth-badge ${gCls}">${gSign}${w.growthPct}% (7日)</span>
                </div>
                <div class="fp-wiki-meta-row">
                  <span>近 7 日八語總覽量：<strong style="color:var(--text-main);font-family:var(--font-mono);">${w.views7d.toLocaleString()}</strong> 次</span>
                  <span class="fp-wiki-langs">${langParts}</span>
                </div>
                <div class="fp-stacked-bar" title="日/韓/英/泰/越/印/法/德 瀏覽佔比">
                  <span class="fp-stack-seg fp-stack-ja" style="width:${pct(w.byLang.ja)}%;"></span>
                  <span class="fp-stack-seg fp-stack-ko" style="width:${pct(w.byLang.ko)}%;"></span>
                  <span class="fp-stack-seg fp-stack-en" style="width:${pct(w.byLang.en)}%;"></span>
                  <span class="fp-stack-seg fp-stack-th" style="width:${pct(w.byLang.th)}%;"></span>
                  <span class="fp-stack-seg fp-stack-vi" style="width:${pct(w.byLang.vi)}%;"></span>
                  <span class="fp-stack-seg fp-stack-id" style="width:${pct(w.byLang.id)}%;"></span>
                  <span class="fp-stack-seg fp-stack-fr" style="width:${pct(w.byLang.fr)}%;"></span>
                  <span class="fp-stack-seg fp-stack-de" style="width:${pct(w.byLang.de)}%;"></span>
                </div>
              </article>
            `;
          }).join('') : '<div class="fp-honest-note">正在載入 Wikimedia Pageviews 多語真實搜尋流量...</div>'}
        </section>

        ${(this.intel.nowAndNext.flightTimeline || []).length > 0 ? `
          <div class="fp-section-heading-row">
            <div class="fp-feed-title">✈️ 即時起降國際班機時間軸（接下來即將落地／起飛 ‧ 官方班表 × 空中雷達）</div>
            <div class="fp-panel-sub">精準顯示表定 vs 預估／實際起降鐘點、航廈登機門、機型與預估出關搭機捷／高捷時間</div>
          </div>
          <section class="fp-timeline-flight-grid" style="margin-bottom:18px;">
            ${this.intel.nowAndNext.flightTimeline.slice(0, 10).map((ft) => {
              const isIn = ft.dir !== 'out';
              const estTime = ft.estimatedTime || ft.timeStr || '--:--';
              const schedTime = ft.scheduledTime || '';
              const hasDiff = schedTime && estTime && schedTime !== estTime;
              const routeTxt = isIn
                ? `${ft.remoteAirport || ''} ${ft.remoteName || ft.city} ➔ ${ft.twAirport}`
                : `${ft.twAirport} ➔ ${ft.remoteAirport || ''} ${ft.remoteName || ft.city}`;
              const gatePart = [ft.terminal, ft.gate ? `${ft.gate}門` : '', ft.aircraft].filter(Boolean).join(' ‧ ');
              return `
                <article class="fp-tl-flight-card is-clickable fp-focusable ${isIn ? 'is-in' : 'is-out'}" tabindex="0" role="button"
                  data-fp-action="open-flight-detail" data-flight-no="${escapeHtml(ft.flightNo)}" data-flight-dir="${isIn ? 'in' : 'out'}" data-tw-airport="${escapeHtml(ft.twAirport || 'TPE')}" data-sched-time="${escapeHtml(ft.scheduledTime || ft.estimatedTime || '')}"
                  title="點擊檢視此班機完整通關時間軸與該國旅客動向">
                  <div class="fp-tl-flight-top">
                    <span class="fp-nn-dir ${isIn ? 'is-in' : 'is-out'}">${isIn ? '🛬 入境落地' : '🛫 出境起飛'}</span>
                    <div class="fp-tl-clock-group">
                      <strong class="fp-tl-clock-main">${escapeHtml(estTime)}</strong>
                      ${schedTime ? `<span class="fp-flt-clock-sched ${hasDiff ? 'is-diff' : ''}">表定 ${escapeHtml(schedTime)}</span>` : ''}
                    </div>
                  </div>
                  <div class="fp-tl-flight-main">
                    <strong>${escapeHtml(ft.flag)} ${escapeHtml(ft.flightNo)} ${escapeHtml(ft.airline)}</strong>
                    <span class="fp-tl-flight-route">${escapeHtml(routeTxt)}</span>
                  </div>
                  <div class="fp-tl-flight-badges">
                    <span class="fp-flt-status-chip">${escapeHtml(ft.status)}</span>
                    ${this._formatFlightDelayPill(ft.delayMin, ft.status)}
                    ${gatePart ? `<span class="fp-tl-gate">${escapeHtml(gatePart)}</span>` : ''}
                    ${ft.radarLive ? '<span class="fp-flt-src is-radar">📡 雷達鎖定</span>' : '<span class="fp-flt-src is-official">📋 官方班表</span>'}
                  </div>
                  ${ft.mrtWindow ? `<div class="fp-tl-mrt-hint">🚇 ${escapeHtml(ft.mrtWindow)}</div>` : ''}
                </article>
              `;
            }).join('')}
          </section>
        ` : ''}

        <div class="fp-section-heading-row">
          <div class="fp-feed-title">🧭 「現在正在發生 ➔ 未來 2–6 小時預測動向」因果推演表</div>
          <div class="fp-panel-sub">結合即時航班表定／實際起降時刻、台北天氣、搜尋動能與分時觀光節律</div>
        </div>
        <div class="fp-forecast-table-wrap">
          <table class="fp-forecast-table">
            <thead>
              <tr>
                <th>預測時窗</th>
                <th>即時觸發訊號</th>
                <th>預估外籍人流與行為變化</th>
                <th>重點影響車站／商圈</th>
              </tr>
            </thead>
            <tbody>
              ${forecastRows.map((row) => `
                <tr>
                  <td data-label="預測時窗" style="font-family:var(--font-mono);font-weight:800;color:var(--fp-accent);white-space:nowrap;">${escapeHtml(row.window)}</td>
                  <td data-label="即時觸發訊號" style="font-weight:700;color:var(--text-main);">${escapeHtml(row.signal)}</td>
                  <td data-label="預估外籍人流變化">${escapeHtml(row.prediction)}</td>
                  <td data-label="重點影響車站／商圈"><div class="fp-zone-tags">${(row.targets || []).map((t) => `<button type="button" class="fp-zone-tag is-clickable fp-focusable" tabindex="0" data-fp-action="jump-north-station" data-station-hint="${escapeHtml(t)}">📍 ${escapeHtml(t)}</button>`).join('')}</div></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>

        <div class="fp-section-heading-row" id="fpForumDirSection" style="margin-top:22px;">
          <div class="fp-feed-title">💬 各國當地熱門旅遊論壇 ＆ 在地遊記直達總覽</div>
          <div class="fp-panel-sub">開放 RSS 站台（note.com、はてな、FlyAgain、VnExpress、TaiwanObsessed 等）已自動即時收錄；附設 Cloudflare／登入防護之熱門討論區（LIHKG、Pantip、4travel、DCInside、Reddit、TripAdvisor）提供一鍵直達查看最新原帖</div>
        </div>
        <section class="fp-forum-dir-grid">
          ${(this.regionalForums || FALLBACK_REGIONAL_FORUMS).map((rf) => {
            const liveCnt = this.posts.filter((p) => p.platform === 'forum' && p.forumCountry === rf.countryCode).length;
            return `
              <article class="fp-forum-dir-card">
                <div class="fp-forum-dir-head">
                  <div style="display:flex;align-items:center;gap:7px;">
                    <span style="font-size:1.2rem;">${escapeHtml(rf.flag)}</span>
                    <strong>${escapeHtml(rf.countryName)}</strong>
                  </div>
                  ${liveCnt > 0 ? `<button type="button" class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" data-fp-action="filter-forum-country" data-val="${escapeHtml(rf.countryCode)}">看站內 ${liveCnt} 則 →</button>` : '<span class="fp-zone-tag">外部直達</span>'}
                </div>
                <div class="fp-forum-dir-live">
                  <span>● 已即時收錄：</span>${escapeHtml((rf.liveFeeds || []).join('、'))}
                </div>
                <div class="fp-forum-dir-links">
                  ${(rf.explorerLinks || []).map((lk) => `
                    <a class="fp-zone-link ${lk.live ? 'is-live' : ''}" href="${escapeHtml(sanitizeHttpUrl(lk.url))}" target="_blank" rel="noopener noreferrer">
                      ${lk.live ? '🟢' : '↗'} ${escapeHtml(lk.label)}
                    </a>
                  `).join('')}
                </div>
              </article>
            `;
          }).join('')}
        </section>
      `;
    }

    /* ---------------- 子分頁 7 匯率雙向試算就地局部更新（輸入時絕不丟失焦點） ---------------- */
    _updateDeepFxValuesInPlace() {
      const dt = (this.intel && this.intel.deepTaiwan) || {};
      const fx = dt.liveFx && Array.isArray(dt.liveFx.items) ? dt.liveFx : { ok: false, items: [] };
      const items = fx.items || [];
      if (this.deepFxDirection === 'twd_to_foreign') {
        const amt = Number.isFinite(Number(this.deepFxTwd)) && Number(this.deepFxTwd) >= 0 ? Number(this.deepFxTwd) : 0;
        items.forEach((it) => {
          const el = document.querySelector(`[data-fx-val-code="${it.code}"]`);
          const rate = Number(it.per1Twd);
          if (el && Number.isFinite(rate) && rate > 0) {
            const dec = Number.isFinite(Number(it.decimals)) ? Number(it.decimals) : 0;
            const conv = Number((rate * amt).toFixed(dec));
            el.textContent = `${it.symbol || ''}${conv.toLocaleString()}`;
          }
        });
        document.querySelectorAll('[data-fp-action="deep-fx-amount"]').forEach((btn) => {
          btn.classList.toggle('active', Number(btn.getAttribute('data-val')) === amt);
        });
        const taxBox = document.getElementById('fpFxTaxHint');
        if (taxBox) {
          if (amt >= 2000) {
            const refundTwd = Math.round(amt * 0.04);
            const netTwd = Math.max(0, Math.round(amt - refundTwd));
            taxBox.innerHTML = `🧾 <strong>符合外籍旅客退稅門檻（滿 NT$2,000）</strong>：實退約 4% 預估可退 <strong class="fp-tabular">NT$ ${refundTwd.toLocaleString()}</strong>，實付約 <strong class="fp-tabular">NT$ ${netTwd.toLocaleString()}</strong>`;
            taxBox.classList.add('is-eligible');
          } else {
            const needMore = Math.max(0, Math.ceil(2000 - amt));
            taxBox.innerHTML = `🧾 距離同店當日退稅門檻 NT$2,000 尚差 <strong class="fp-tabular">NT$ ${needMore.toLocaleString()}</strong>（滿額享 5% 營業稅實退約 4%）`;
            taxBox.classList.remove('is-eligible');
          }
        }
      } else {
        const fCode = this.deepFxForeignCode || 'JPY';
        const fAmt = Number.isFinite(Number(this.deepFxForeignAmt)) && Number(this.deepFxForeignAmt) >= 0 ? Number(this.deepFxForeignAmt) : 0;
        const spec = items.find((x) => x.code === fCode) || items[0];
        const resEl = document.getElementById('fpFxReverseResult');
        const subEl = document.getElementById('fpFxReverseSub');
        if (spec && Number.isFinite(Number(spec.per1Twd)) && Number(spec.per1Twd) > 0) {
          const twdVal = Math.round(fAmt / Number(spec.per1Twd));
          if (resEl) resEl.textContent = `NT$ ${twdVal.toLocaleString()}`;
          if (subEl) {
            const bobaCnt = (twdVal / 65).toFixed(1);
            const beefCnt = (twdVal / 180).toFixed(1);
            subEl.textContent = `≈ 可買 ${bobaCnt} 杯手搖珍奶 (NT$65) 或 ${beefCnt} 碗台北紅燒牛肉麵 (NT$180)`;
          }
        }
      }
    }

    /* ---------------- 子分頁 7：在台外國人深度情報（V6 全維度旗艦版） ---------------- */
    _renderDeepTaiwanView() {
      const container = document.getElementById('fpSubView_deep');
      if (!container) return;
      const dt = (this.intel && this.intel.deepTaiwan) || {};
      const regWeather = Array.isArray(dt.regionalWeather) ? dt.regionalWeather : [];
      const fx = dt.liveFx && Array.isArray(dt.liveFx.items) ? dt.liveFx : { ok: false, items: [] };
      const demo = dt.residentDemographics || null;
      const allNbs = Array.isArray(dt.expatNeighborhoods) ? dt.expatNeighborhoods : [];
      const shop = dt.shoppingTaxRefund || null;
      const fests = Array.isArray(dt.festivalCalendar) ? dt.festivalCalendar : [];
      const briefings = Array.isArray(dt.expatBriefings) ? dt.expatBriefings : [];
      const guide = Array.isArray(dt.practicalGuide) ? dt.practicalGuide : [];
      const budgets = Array.isArray(dt.dailyBudgetTwd) ? dt.dailyBudgetTwd : [];
      const priceBenchmarks = Array.isArray(dt.priceBenchmarks) ? dt.priceBenchmarks : [
        { id: 'boba', icon: '🧋', name: '珍奶', twd: 65 },
        { id: 'mrt_airport', icon: '🚇', name: '機捷', twd: 160 },
        { id: 'beef_noodle', icon: '🍜', name: '牛肉麵', twd: 180 },
        { id: 'night_market', icon: '🍢', name: '夜市組', twd: 350 },
        { id: 'hsr_south', icon: '🚅', name: '高鐵北高', twd: 1490 },
        { id: 'tax_refund', icon: '🧾', name: '退稅門檻', twd: 2000 }
      ];
      const visaMatrix = Array.isArray(dt.visaEntryMatrix) ? dt.visaEntryMatrix : [];
      const livingSurvival = Array.isArray(dt.livingSurvival) ? dt.livingSurvival : [];
      const expatLifeAll = Array.isArray(dt.expatLifePulse) ? dt.expatLifePulse : [];
      const expatLifeFiltered = this.deepLifeBoard === 'all'
        ? expatLifeAll
        : expatLifeAll.filter((it) => it.board === this.deepLifeBoard);
      const sentiment = dt.sentimentPulse && Array.isArray(dt.sentimentPulse.praiseTop) ? dt.sentimentPulse : null;
      const longStaySteps = Array.isArray(dt.expatLongStaySteps) ? dt.expatLongStaySteps : [];
      const halalGuide = dt.halalMuslimGuide && Array.isArray(dt.halalMuslimGuide.prayerRooms) ? dt.halalMuslimGuide : null;
      const embassies = Array.isArray(dt.embassyOffices) ? dt.embassyOffices : [];
      const fxCount = fx.items.length || 14;

      let filteredNbs = allNbs
        .filter((nb) => {
          if (this.deepRegion !== 'all' && nb.region !== this.deepRegion) return false;
          if (this.deepGroup !== 'all' && nb.group !== this.deepGroup) return false;
          return true;
        })
        .map((nb) => {
          const exactLiveCnt = this.posts.filter((p) => this._matchNeighborhoodPost(nb, p)).length;
          return {
            ...nb,
            _exactLiveCnt: exactLiveCnt,
            _displayMentions: exactLiveCnt > 0 ? exactLiveCnt : Number(nb.liveMentions || 0)
          };
        });
      if (this.deepNbSort === 'heat') {
        filteredNbs = filteredNbs.slice().sort((a, b) => (b._displayMentions - a._displayMentions) || (b._exactLiveCnt - a._exactLiveCnt));
      }

      const shopCountries = (shop && Array.isArray(shop.byCountry)) ? shop.byCountry : [];
      const activeShop = shopCountries.find((c) => c.code === this.deepShopCountry) || shopCountries[0] || null;
      const fxAmt = Number.isFinite(Number(this.deepFxTwd)) && Number(this.deepFxTwd) >= 0 ? Number(this.deepFxTwd) : 1000;
      const fxPresetAmounts = [100, 500, 1000, 2000, 5000, 10000];
      const activeForeignSpec = fx.items.find((x) => x.code === this.deepFxForeignCode) || fx.items[0] || null;
      const reverseTwdVal = activeForeignSpec && Number(activeForeignSpec.per1Twd) > 0
        ? Math.round((Number(this.deepFxForeignAmt) || 0) / Number(activeForeignSpec.per1Twd))
        : 0;

      const regTabs = [
        { id: 'all', label: `全台灣 (${allNbs.length})` },
        { id: 'north', label: '北部' },
        { id: 'central', label: '中部' },
        { id: 'south', label: '南部' },
        { id: 'east', label: '東台灣＆恆春' }
      ];
      const grpTabs = [
        { id: 'all', label: '🌐 全部族群' },
        { id: 'expat_pro', label: '💼 僑民與外商白領' },
        { id: 'student_nomad', label: '🎓 留學與數位遊牧' },
        { id: 'sea_community', label: '🌏 東南亞移工與新住民' },
        { id: 'tourist_hub', label: '🧳 國際觀光潮旅' }
      ];
      const lifeTabs = [
        { id: 'all', label: `全部主題 (${expatLifeAll.length})` },
        { id: 'visa', label: `🛂 簽證與金卡 (${expatLifeAll.filter((x) => x.board === 'visa').length})` },
        { id: 'work', label: `💼 在台工作 (${expatLifeAll.filter((x) => x.board === 'work').length})` },
        { id: 'life', label: `🏠 生活與租屋 (${expatLifeAll.filter((x) => x.board === 'life').length})` }
      ];
      const anchorItems = [
        { id: 'fpDeepSec_weather', label: '🌤️ 6區氣象空品' },
        { id: 'fpDeepSec_fx', label: `💱 ${fxCount}國匯率` },
        { id: 'fpDeepSec_life', label: '🗣️ 外僑熱議' },
        { id: 'fpDeepSec_sentiment', label: '🧠 口碑與痛點' },
        { id: 'fpDeepSec_neighborhoods', label: '🏘️ 14聚落' },
        { id: 'fpDeepSec_demo', label: '🏛️ 居留結構' },
        { id: 'fpDeepSec_shopping', label: '🛍️ 退稅伴手禮' },
        { id: 'fpDeepSec_visa', label: '🛂 免簽與金卡' },
        { id: 'fpDeepSec_halal', label: '🕌 清真友善' },
        { id: 'fpDeepSec_events', label: '🎉 活動節慶' },
        { id: 'fpDeepSec_guide', label: '🏛️ 駐台辦事處＆熱線' }
      ];

      const fmtDeltaBadge = (pct, periodLabel) => {
        if (!Number.isFinite(Number(pct))) return '';
        const n = Number(pct);
        const cls = n > 0.15 ? 'is-up' : (n < -0.15 ? 'is-down' : 'is-flat');
        const arrow = n > 0.15 ? '▲' : (n < -0.15 ? '▼' : '•');
        const sign = n > 0 ? '+' : '';
        return `<span class="fp-fx-delta ${cls}" title="${periodLabel}外幣換新台幣購買力變動（正值表示外幣來台變划算）">${arrow} ${sign}${n.toFixed(1)}% (${periodLabel})</span>`;
      };

      const taxHintHtml = fxAmt >= 2000
        ? `🧾 <strong>符合外籍旅客退稅門檻（滿 NT$2,000）</strong>：實退約 4% 預估可退 <strong class="fp-tabular">NT$ ${Math.round(fxAmt * 0.04).toLocaleString()}</strong>，實付約 <strong class="fp-tabular">NT$ ${Math.round(fxAmt * 0.96).toLocaleString()}</strong>`
        : `🧾 距離同店當日退稅門檻 NT$2,000 尚差 <strong class="fp-tabular">NT$ ${Math.ceil(2000 - fxAmt).toLocaleString()}</strong>（滿額享 5% 營業稅實退約 4%）`;

      const maxPraise = sentiment ? Math.max(1, ...sentiment.praiseTop.map((x) => Number(x.count) || 0)) : 1;
      const maxPain = sentiment ? Math.max(1, ...sentiment.painTop.map((x) => Number(x.count) || 0)) : 1;

      container.innerHTML = `
        <div class="fp-subview-banner">
          <div class="fp-subview-banner-top">
            <div>
              <div class="fp-subview-heading">🧭 在台外國人全維度深度情報（6區氣象AQI × 14國匯率 × 外僑熱議 × 口碑痛點 × 清真＆駐台辦事處）</div>
              <div class="fp-subview-desc">整合<strong>全台約 88–92 萬名常住外籍人士＋國際自由行客群</strong>的 6 大旅遊圈氣象與 AQI、14 國即時匯率購買力與 7日／30日趨勢、Forumosa 簽證／工作／租屋即時熱議、真實語料口碑 vs 痛點分析、14 大聚落、就業金卡攻略、清真友善指南與 10 國駐台辦事處急難專線。</div>
            </div>
            <span class="fp-status-pill ${fx.ok || regWeather.length > 0 ? 'is-on' : 'is-off'}">${fx.ok ? '● 6區氣象 ‧ 14國匯率 ‧ 外僑論壇已同步' : '● 深度情報庫已就緒'}</span>
          </div>
          <nav class="fp-deep-anchor-bar" aria-label="在台深度情報區塊快速導覽">
            ${anchorItems.map((a) => `
              <button type="button" class="fp-pill fp-anchor-pill fp-focusable" tabindex="0"
                data-fp-action="deep-anchor-jump" data-target="${a.id}">${a.label}</button>
            `).join('')}
          </nav>
        </div>

        <!-- 區塊 1：全台 6 大旅遊圈即時氣象 ＋ AQI 空品 ＋ 日落時刻 ＋ 3 日預報（可點擊篩選下方聚落） -->
        <div class="fp-section-heading-row fp-deep-section-anchor" id="fpDeepSec_weather">
          <div class="fp-feed-title">🌤️ 全台 6 大旅遊圈即時氣象、AQI 空品與 3 日預報（北・中・南・東・墾丁・澎湖）</div>
          <div class="fp-panel-sub">${escapeHtml(dt.weatherFlowSummary || '點擊任一區域氣象卡可立即篩選該區外國人生活聚落')}</div>
        </div>
        <section class="fp-deep-weather-grid">
          ${regWeather.length > 0 ? regWeather.map((w) => {
            const mappedReg = w.id === 'kenting' ? 'east' : w.id;
            const isSelReg = this.deepRegion !== 'all' && this.deepRegion === mappedReg;
            const aqiCls = w.aqiLevel ? `aqi-${w.aqiLevel}` : 'aqi-unknown';
            const f3 = Array.isArray(w.forecast3d) ? w.forecast3d.slice(0, 3) : [];
            return `
              <button type="button" class="fp-deep-weather-card is-interactive ${w.isRainy ? 'is-rainy' : 'is-clear'} ${isSelReg ? 'is-selected' : ''} fp-focusable" tabindex="0"
                data-fp-action="deep-weather-filter" data-region="${escapeHtml(w.id)}" title="點擊篩選「${escapeHtml(w.regionName)}」外國人生活聚落">
                <div class="fp-dw-top">
                  <span class="fp-dw-city">${escapeHtml(w.icon || '🌤️')} ${escapeHtml(w.city)}（${escapeHtml(w.regionName)}）</span>
                  <span class="fp-dw-temp">${w.tempC !== null && w.tempC !== undefined ? `${escapeHtml(String(w.tempC))}°C` : '--'}</span>
                </div>
                <div class="fp-dw-meta">
                  <span>${escapeHtml(w.conditionLabel || '')}</span>
                  ${Number.isFinite(Number(w.apparentTempC)) ? `<span>體感 ${escapeHtml(String(w.apparentTempC))}°C</span>` : ''}
                  <span>💧 ${w.rainProb !== null && w.rainProb !== undefined ? `${w.rainProb}%` : '--'}</span>
                  ${w.humidity !== null && w.humidity !== undefined ? `<span>濕度 ${w.humidity}%</span>` : ''}
                </div>
                <div class="fp-dw-env-row">
                  ${Number.isFinite(Number(w.usAqi))
                    ? `<span class="fp-aqi-badge ${aqiCls}">🍃 AQI ${w.usAqi} ${escapeHtml(w.aqiLabel || '')}${Number.isFinite(Number(w.pm25)) ? ` ‧ PM2.5 ${w.pm25}` : ''}</span>`
                    : ''}
                  ${w.sunset ? `<span class="fp-sunset-chip">🌇 日落 ${escapeHtml(w.sunset)}</span>` : ''}
                </div>
                ${f3.length > 0 ? `
                  <div class="fp-dw-3d-row">
                    ${f3.map((d) => `
                      <span class="fp-dw-3d-item">
                        <strong>${escapeHtml(d.label)}</strong> ${escapeHtml(d.icon)} ${d.minC ?? '--'}–${d.maxC ?? '--'}°
                      </span>
                    `).join('')}
                  </div>
                ` : ''}
                <div class="fp-dw-spots">📍 ${escapeHtml(w.spotsHint || '')}</div>
              </button>
            `;
          }).join('') : '<div class="fp-honest-note">正在同步全台 6 大旅遊圈即時氣象與 AQI 空品...</div>'}
        </section>

        <!-- 區塊 2：國際旅人雙向即時匯率購買力試算（14 國貨幣）＋ 台灣經典物價 ＋ 退稅即時預估 -->
        <div class="fp-section-heading-row fp-deep-section-anchor" id="fpDeepSec_fx">
          <div class="fp-feed-title">💱 ${fxCount} 國旅人雙向即時匯率購買力 ＆ 台灣物價退稅試算（含 7日／30日趨勢）</div>
          <div class="fp-panel-sub">${escapeHtml(fx.source || 'Open ExchangeRate API')} ‧ 涵蓋日/韓/港/美/印尼/越/菲/泰/星/馬/澳/加/英/歐 14 大客源貨幣</div>
        </div>
        <section class="fp-panel fp-fx-panel" style="padding:14px 16px;margin-bottom:18px;">
          <div class="fp-fx-toolbar">
            <div class="fp-display-segmented" role="group" aria-label="匯率換算方向">
              <button type="button" class="fp-seg-btn fp-focusable ${this.deepFxDirection === 'twd_to_foreign' ? 'active' : ''}" tabindex="0"
                data-fp-action="deep-fx-direction" data-val="twd_to_foreign">🇹🇼 台幣 ➔ ${fxCount}國貨幣</button>
              <button type="button" class="fp-seg-btn fp-focusable ${this.deepFxDirection === 'foreign_to_twd' ? 'active' : ''}" tabindex="0"
                data-fp-action="deep-fx-direction" data-val="foreign_to_twd">🌍 外幣 ➔ 新台幣</button>
            </div>
            ${this.deepFxDirection === 'twd_to_foreign' ? `
              <label class="fp-fx-input-wrap" for="fpFxCustomInput">
                <span>NT$</span>
                <input type="number" id="fpFxCustomInput" class="fp-fx-number-input" min="0" max="99999999" step="50" value="${fxAmt}" inputmode="numeric" aria-label="自由輸入新台幣金額" />
              </label>
            ` : `
              <div class="fp-fx-reverse-controls">
                <select id="fpFxForeignSelect" class="fp-fx-select" aria-label="選擇外幣幣別">
                  ${fx.items.map((it) => `
                    <option value="${escapeHtml(it.code)}" ${it.code === (activeForeignSpec ? activeForeignSpec.code : 'JPY') ? 'selected' : ''}>
                      ${escapeHtml(it.flag)} ${escapeHtml(it.code)} ${escapeHtml(it.name)}
                    </option>
                  `).join('')}
                </select>
                <input type="number" id="fpFxForeignInput" class="fp-fx-number-input" min="0" max="999999999" step="100" value="${Number(this.deepFxForeignAmt) || 10000}" inputmode="numeric" aria-label="輸入外幣金額" />
              </div>
            `}
          </div>

          ${this.deepFxDirection === 'twd_to_foreign' ? `
            <div class="fp-filter-row" style="margin:10px 0 8px;">
              <span class="fp-filter-row-label">💵 常用金額</span>
              <div class="fp-pill-strip">
                ${fxPresetAmounts.map((amt) => `
                  <button type="button" class="fp-pill fp-focusable ${fxAmt === amt ? 'active' : ''}" tabindex="0"
                    data-fp-action="deep-fx-amount" data-val="${amt}">NT$ ${amt.toLocaleString()}</button>
                `).join('')}
              </div>
            </div>
            <div class="fp-filter-row" style="margin-bottom:10px;">
              <span class="fp-filter-row-label">🧋 台灣物價</span>
              <div class="fp-pill-strip">
                ${priceBenchmarks.map((pb) => `
                  <button type="button" class="fp-pill fp-focusable ${fxAmt === pb.twd ? 'active' : ''}" tabindex="0"
                    data-fp-action="deep-fx-amount" data-val="${pb.twd}" title="${escapeHtml(pb.note || pb.name)}">
                    ${pb.icon} ${escapeHtml(pb.name)} ${Number(pb.twd).toLocaleString()}
                  </button>
                `).join('')}
              </div>
            </div>
            <div id="fpFxTaxHint" class="fp-fx-tax-hint ${fxAmt >= 2000 ? 'is-eligible' : ''}">${taxHintHtml}</div>
            ${fx.items.length > 0 ? `
              <div class="fp-fx-grid">
                ${fx.items.map((it) => {
                  const rate = Number(it.per1Twd);
                  const dec = Number.isFinite(Number(it.decimals)) ? Number(it.decimals) : 0;
                  const converted = Number.isFinite(rate) && rate > 0 ? Number((rate * fxAmt).toFixed(dec)) : null;
                  const deltaHtml = [
                    fmtDeltaBadge(it.change7dPct, '7日'),
                    fmtDeltaBadge(it.change30dPct, '30日')
                  ].filter(Boolean).join('');
                  return `
                    <div class="fp-fx-card">
                      <div class="fp-fx-head">
                        <span>${escapeHtml(it.flag)} ${escapeHtml(it.name)}</span>
                        <span class="fp-fx-code">${escapeHtml(it.code)}</span>
                      </div>
                      <div class="fp-fx-val" data-fx-val-code="${escapeHtml(it.code)}">${converted !== null ? `${escapeHtml(it.symbol)}${converted.toLocaleString()}` : '--'}</div>
                      <div class="fp-fx-foot">
                        <span class="fp-fx-rate">1 TWD ≈ ${Number.isFinite(rate) ? `${escapeHtml(it.symbol)}${rate.toFixed(dec >= 2 ? 4 : 2)}` : '--'}</span>
                        <span class="fp-fx-deltas">${deltaHtml}</span>
                      </div>
                    </div>
                  `;
                }).join('')}
              </div>
            ` : '<div class="fp-honest-note">即時匯率載入中，請按頂部「🔄 即時更新」重新同步。</div>'}
          ` : `
            <div class="fp-fx-reverse-box">
              <div class="fp-fx-reverse-label">換算約合新台幣（台灣當地消費購買力）</div>
              <div id="fpFxReverseResult" class="fp-fx-reverse-val">NT$ ${reverseTwdVal.toLocaleString()}</div>
              <div id="fpFxReverseSub" class="fp-fx-reverse-sub">≈ 可買 ${(reverseTwdVal / 65).toFixed(1)} 杯手搖珍奶 (NT$65) 或 ${(reverseTwdVal / 180).toFixed(1)} 碗台北紅燒牛肉麵 (NT$180)</div>
            </div>
          `}

          ${budgets.length > 0 ? `
            <div class="fp-budget-row">
              ${budgets.map((b) => `
                <button type="button" class="fp-budget-chip is-interactive fp-focusable ${this.deepFxDirection === 'twd_to_foreign' && fxAmt === Number(b.twd) ? 'active' : ''}" tabindex="0"
                  data-fp-action="deep-fx-amount" data-val="${Number(b.twd)}" title="點擊帶入此日均預算換算 ${fxCount} 國幣別">
                  <strong>${escapeHtml(b.tier)}：NT$ ${Number(b.twd).toLocaleString()}／日 ↗</strong>
                  <span>${escapeHtml(b.desc)}</span>
                </button>
              `).join('')}
            </div>
          ` : ''}
        </section>

        <!-- 區塊 2.5：在台外僑即時熱議脈動（Forumosa 簽證金卡 / 工作遠距 / 生活租屋） -->
        <div class="fp-subview-banner fp-deep-section-anchor" id="fpDeepSec_life" style="margin-bottom:12px;">
          <div class="fp-subview-banner-top">
            <div>
              <div class="fp-feed-title">🗣️ 在台外僑即時熱議脈動（簽證金卡 × 工作求職 × 租屋生活）</div>
              <div class="fp-panel-sub">即時串接台灣最大在台外國人論壇 Forumosa 三大生活專板並自動附繁中翻譯，掌握常住外僑此刻最關心的真實議題</div>
            </div>
            <span class="fp-feed-count-badge">顯示 ${expatLifeFiltered.length} / ${expatLifeAll.length} 則熱議</span>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">🗂️ 討論專板</span>
            <div class="fp-pill-strip">
              ${lifeTabs.map((t) => `
                <button type="button" class="fp-pill fp-focusable ${this.deepLifeBoard === t.id ? 'active' : ''}" tabindex="0"
                  data-fp-action="deep-life-board" data-val="${t.id}">${escapeHtml(t.label)}</button>
              `).join('')}
            </div>
          </div>
        </div>
        <section class="fp-expat-life-grid" style="margin-bottom:18px;">
          ${expatLifeFiltered.length > 0 ? expatLifeFiltered.map((item) => `
            <a class="fp-expat-life-card fp-focusable" href="${escapeHtml(sanitizeHttpUrl(item.url))}" target="_blank" rel="noopener noreferrer">
              <div class="fp-expat-life-top">
                <span class="fp-zone-tag is-${item.board === 'visa' ? 'stay' : (item.board === 'work' ? 'food' : 'general')}">${escapeHtml(item.boardLabel || '在台外僑')}</span>
                <span class="fp-expat-life-time">${escapeHtml(formatRelativeTime(Date.parse(item.updatedAt)))}</span>
              </div>
              ${item.titleZh ? `<div class="fp-expat-life-zh">🇹🇼 ${escapeHtml(item.titleZh)}</div>` : ''}
              <div class="fp-expat-life-orig">${escapeHtml(item.title)}</div>
              <div class="fp-expat-life-stats">
                <span>💬 ${Number(item.replies || 0)} 則回覆</span>
                <span>👁️ ${Number(item.views || 0).toLocaleString()} 瀏覽</span>
                ${Number(item.likes || 0) > 0 ? `<span>❤️ ${Number(item.likes)}</span>` : ''}
                <span class="fp-expat-life-ext">看原討論 ↗</span>
              </div>
            </a>
          `).join('') : '<div class="fp-honest-note">此專板暫無最新討論或正在同步 Forumosa 外僑生活專板...</div>'}
        </section>

        <!-- 區塊 2.8：外國人來台即時口碑亮點 vs 求助痛點分析（100% 源自本輪真實語料） -->
        ${sentiment ? `
          <div class="fp-section-heading-row fp-deep-section-anchor" id="fpDeepSec_sentiment">
            <div class="fp-feed-title">🧠 外國人來台即時口碑亮點 vs 求助痛點分析（樣本 n=${Number(sentiment.sampleSize || 0)}）</div>
            <div class="fp-panel-sub">${escapeHtml(sentiment.basis || '100% 源自本輪即時社群貼文與外僑論壇實測統計')}</div>
          </div>
          <section class="fp-sentiment-grid" style="margin-bottom:18px;">
            <div class="fp-panel fp-sentiment-col is-praise">
              <div class="fp-sentiment-col-head">
                <strong>💚 實測最受外國人稱讚亮點 Top 5</strong>
                <span class="fp-zone-tag">好評聲量</span>
              </div>
              <div class="fp-sentiment-list">
                ${sentiment.praiseTop.map((item) => `
                  <div class="fp-sent-row">
                    <div class="fp-sent-row-top">
                      <span>${item.icon} ${escapeHtml(item.label)}</span>
                      <strong class="fp-tabular">${Number(item.count || 0)} 則（${Number(item.sharePct || 0)}%）</strong>
                    </div>
                    <div class="fp-bar-track"><div class="fp-bar-fill fp-sent-bar-fill is-praise" style="width:${Math.max(item.count > 0 ? 8 : 0, Math.round((Number(item.count || 0) / maxPraise) * 100))}%;"></div></div>
                  </div>
                `).join('')}
              </div>
            </div>
            <div class="fp-panel fp-sentiment-col is-pain">
              <div class="fp-sentiment-col-head">
                <strong>🧡 實測外國人最常求助／痛點 Top 5</strong>
                <span class="fp-zone-tag is-food">實務痛點</span>
              </div>
              <div class="fp-sentiment-list">
                ${sentiment.painTop.map((item) => `
                  <div class="fp-sent-row">
                    <div class="fp-sent-row-top">
                      <span>${item.icon} ${escapeHtml(item.label)}</span>
                      <strong class="fp-tabular">${Number(item.count || 0)} 則（${Number(item.sharePct || 0)}%）</strong>
                    </div>
                    <div class="fp-bar-track"><div class="fp-bar-fill fp-sent-bar-fill is-pain" style="width:${Math.max(item.count > 0 ? 8 : 0, Math.round((Number(item.count || 0) / maxPain) * 100))}%;"></div></div>
                  </div>
                `).join('')}
              </div>
            </div>
          </section>
        ` : ''}

        <!-- 區塊 3：全台 14 大在台外國人生活聚落與週末集散地雷達 -->
        <div class="fp-subview-banner fp-deep-section-anchor" id="fpDeepSec_neighborhoods" style="margin-bottom:12px;">
          <div class="fp-subview-banner-top">
            <div>
              <div class="fp-feed-title">🏘️ 全台 14 大在台外國人生活聚落 ＆ 週末集散地深度地圖</div>
              <div class="fp-panel-sub">精準對應多語商圈別名並自動去作者重複；點「🔍 查站內動態」將以完全一致的多語條件篩選動態牆</div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <button type="button" class="fp-pill fp-focusable ${this.deepNbSort === 'heat' ? 'active' : ''}" tabindex="0" data-fp-action="deep-nb-sort" data-val="heat">🔥 站內熱度優先</button>
              <button type="button" class="fp-pill fp-focusable ${this.deepNbSort === 'order' ? 'active' : ''}" tabindex="0" data-fp-action="deep-nb-sort" data-val="order">📍 北到南順序</button>
              <span class="fp-feed-count-badge">顯示 ${filteredNbs.length} / ${allNbs.length} 聚落</span>
            </div>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">📍 地區篩選</span>
            <div class="fp-pill-strip">
              ${regTabs.map((t) => `
                <button type="button" class="fp-pill fp-focusable ${this.deepRegion === t.id ? 'active' : ''}" tabindex="0"
                  data-fp-action="deep-region" data-val="${t.id}">${escapeHtml(t.label)}</button>
              `).join('')}
            </div>
          </div>
          <div class="fp-filter-row">
            <span class="fp-filter-row-label">👥 族群類型</span>
            <div class="fp-pill-strip">
              ${grpTabs.map((t) => `
                <button type="button" class="fp-pill fp-focusable ${this.deepGroup === t.id ? 'active' : ''}" tabindex="0"
                  data-fp-action="deep-group" data-val="${t.id}">${escapeHtml(t.label)}</button>
              `).join('')}
            </div>
          </div>
        </div>
        <section class="fp-nb-grid">
          ${filteredNbs.map((nb) => {
            const gmUrl = sanitizeHttpUrl(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${nb.name} ${nb.city}`)}`);
            const igTag = encodeURIComponent((nb.keywords && nb.keywords[0]) || nb.name);
            const igUrl = sanitizeHttpUrl(`https://www.instagram.com/explore/tags/${igTag}/`);
            const searchKw = (nb.keywords && nb.keywords[0]) || nb.city;
            const exactLiveCnt = Number(nb._exactLiveCnt || 0);
            const badgeCnt = Number(nb._displayMentions || 0);
            return `
              <article class="fp-zone-card">
                <div class="fp-zone-head">
                  <div>
                    <div class="fp-zone-name">${(nb.flags || []).join(' ')} ${escapeHtml(nb.name)}</div>
                    <div class="fp-zone-sub">${escapeHtml(nb.city)} ‧ 🚇 ${escapeHtml(nb.station)}</div>
                  </div>
                  ${badgeCnt > 0
                    ? `<span class="fp-heat-badge is-hot">🔥 站內 ${badgeCnt} 則提及</span>`
                    : `<span class="fp-heat-badge is-cool">${escapeHtml(nb.groupLabel)}</span>`}
                </div>
                <div style="font-size:0.77rem;color:var(--text-secondary);line-height:1.5;">${escapeHtml(nb.vibe)}</div>
                <div class="fp-zone-tags">
                  ${(nb.highlights || []).map((h) => `<span class="fp-zone-tag">✨ ${escapeHtml(h)}</span>`).join('')}
                </div>
                <div class="fp-zone-meta">
                  <span>⏰ 聚集尖峰：${escapeHtml(nb.peakTime)}</span>
                </div>
                <div class="fp-zone-links">
                  <button type="button" class="fp-zone-link fp-focusable" tabindex="0" data-fp-action="deep-nb-search" data-nb-id="${escapeHtml(nb.id)}" data-kw="${escapeHtml(searchKw)}">🔍 查站內動態${exactLiveCnt > 0 ? ` (${exactLiveCnt})` : ''}</button>
                  <a class="fp-zone-link" href="${escapeHtml(gmUrl)}" target="_blank" rel="noopener noreferrer">🗺️ Google 地圖</a>
                  <a class="fp-zone-link" href="${escapeHtml(igUrl)}" target="_blank" rel="noopener noreferrer">📷 IG 實拍</a>
                </div>
              </article>
            `;
          }).join('')}
        </section>

        <!-- 區塊 4：在台外籍人口與居留結構（官方統計基準） -->
        ${demo ? `
          <div class="fp-section-heading-row fp-deep-section-anchor" id="fpDeepSec_demo">
            <div class="fp-feed-title">🏛️ 在台外籍居留人口與 4 大外籍身分結構</div>
            <div class="fp-panel-sub">${escapeHtml(demo.source)}（透明標示為官方統計結構基準）</div>
          </div>
          <section class="fp-panel" style="padding:14px 16px;margin-bottom:18px;">
            <div class="fp-honest-note" style="margin-bottom:12px;">
              📊 <strong>${escapeHtml(demo.totalResidentsLabel)}</strong> — ${escapeHtml(demo.note)}
            </div>
            <div class="fp-demo-roles-grid">
              ${(demo.roles || []).map((r) => `
                <article class="fp-demo-role-card">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
                    <strong style="font-size:0.86rem;color:var(--text-main);">${r.icon} ${escapeHtml(r.label)}</strong>
                    <span class="fp-zone-tag">${escapeHtml(r.countLabel)}</span>
                  </div>
                  <div style="font-size:0.74rem;color:var(--text-secondary);line-height:1.45;">📍 核心聚落：${escapeHtml(r.hubs)}</div>
                  <div style="font-size:0.72rem;color:var(--text-muted);">⏰ 活躍尖峰：${escapeHtml(r.peak)}</div>
                </article>
              `).join('')}
            </div>
            <div class="fp-demo-nat-list">
              ${(demo.byNationality || []).map((n) => `
                <div class="fp-demo-nat-row">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:0.8rem;">
                    <strong>${escapeHtml(n.flag)} ${escapeHtml(n.name)} <span style="font-weight:600;color:var(--text-muted);font-size:0.73rem;">（${escapeHtml(n.mainRole)}）</span></strong>
                    <span class="fp-tabular" style="font-weight:800;color:var(--fp-accent);">${n.sharePct}%</span>
                  </div>
                  <div class="fp-bar-track" style="margin:5px 0;"><div class="fp-bar-fill" style="width:${Math.min(100, Math.round(n.sharePct * 2.6))}%;"></div></div>
                  <div style="font-size:0.72rem;color:var(--text-muted);">週末集散熱區：${escapeHtml(n.weekendHub)}</div>
                </div>
              `).join('')}
            </div>
          </section>
        ` : ''}

        <!-- 區塊 5：各國旅客必買伴手禮矩陣 × 外國人退稅攻略與血拚熱區 -->
        ${shop ? `
          <div class="fp-section-heading-row fp-deep-section-anchor" id="fpDeepSec_shopping">
            <div class="fp-feed-title">🛍️ 各國旅客必買伴手禮矩陣 ＆ 外國人退稅血拚全攻略</div>
            <div class="fp-panel-sub">精準掌握不同國籍最愛掃貨清單、24H 補貨點與離境退稅動線</div>
          </div>
          <section class="fp-panel" style="padding:14px 16px;margin-bottom:18px;">
            <div class="fp-tax-grid">
              ${(shop.taxRefundRules || []).map((tr) => `
                <div class="fp-tax-card">
                  <div style="font-weight:800;font-size:0.86rem;color:var(--text-main);margin-bottom:4px;">${tr.icon} ${escapeHtml(tr.title)}</div>
                  <div style="font-size:0.75rem;color:var(--text-secondary);line-height:1.5;">${escapeHtml(tr.desc)}</div>
                </div>
              `).join('')}
            </div>
            <div class="fp-filter-row" style="margin:12px 0;">
              <span class="fp-filter-row-label">🎁 切換國別</span>
              <div class="fp-pill-strip">
                ${shopCountries.map((sc) => `
                  <button type="button" class="fp-pill fp-focusable ${activeShop && activeShop.code === sc.code ? 'active' : ''}" tabindex="0"
                    data-fp-action="deep-shop-country" data-val="${escapeHtml(sc.code)}">${escapeHtml(sc.flag)} ${escapeHtml(sc.name.replace('旅客必買清單', ''))}</button>
                `).join('')}
              </div>
            </div>
            ${activeShop ? `
              <div class="fp-shop-detail-box">
                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
                  <strong style="font-size:0.94rem;color:var(--text-main);">${escapeHtml(activeShop.flag)} ${escapeHtml(activeShop.name)}</strong>
                  <span class="fp-heat-badge is-warm">💳 ${escapeHtml(activeShop.avgSpend)}</span>
                </div>
                <div style="font-size:0.75rem;font-weight:700;color:var(--text-muted);margin-bottom:6px;">🔥 必掃伴手禮 Top 5：</div>
                <div class="fp-zone-tags" style="margin-bottom:10px;">
                  ${(activeShop.topItems || []).map((it) => `<span class="fp-zone-tag is-food">🛍️ ${escapeHtml(it)}</span>`).join('')}
                </div>
                <div style="font-size:0.75rem;font-weight:700;color:var(--text-muted);margin-bottom:6px;">🏬 該國最常去採買門市／商圈：</div>
                <div class="fp-zone-tags">
                  ${(activeShop.topStores || []).map((stName) => `<span class="fp-zone-tag is-stay">📍 ${escapeHtml(stName)}</span>`).join('')}
                </div>
              </div>
            ` : ''}
            <div class="fp-shop-zones-grid">
              ${(shop.hotZones || []).map((hz) => `
                <div class="fp-shop-zone-mini">
                  <div style="font-weight:800;font-size:0.81rem;color:var(--text-main);">🏬 ${escapeHtml(hz.name)}</div>
                  <div style="font-size:0.72rem;color:var(--text-muted);">${escapeHtml(hz.city)} ‧ 🚇 ${escapeHtml(hz.station)}</div>
                  <div style="font-size:0.73rem;color:var(--fp-accent);font-weight:700;margin-top:3px;">✓ ${escapeHtml(hz.tag)}</div>
                </div>
              `).join('')}
            </div>
          </section>
        ` : ''}

        <!-- 區塊 6：12 國免簽入境與 TWAC 線上入國登記表 ＋ 台灣生活生存必備錦囊 -->
        ${(visaMatrix.length > 0 || livingSurvival.length > 0) ? `
          <div class="fp-section-heading-row fp-deep-section-anchor" id="fpDeepSec_visa">
            <div class="fp-feed-title">🛂 12 大客源國免簽入境矩陣 ＆ 在台生活生存必備錦囊</div>
            <div class="fp-panel-sub">外交部領事事務局常規免簽天數、TWAC 線上入國登記表與旅人／新到外僑最常問 6 大生活須知</div>
          </div>
          ${visaMatrix.length > 0 ? `
            <section class="fp-visa-grid" style="margin-bottom:14px;">
              ${visaMatrix.map((v) => `
                <article class="fp-visa-card">
                  <div class="fp-visa-head">
                    <strong>${escapeHtml(v.flag)} ${escapeHtml(v.country)}</strong>
                    <span class="fp-zone-tag is-stay">${escapeHtml(v.badge)}</span>
                  </div>
                  <div class="fp-visa-days">${escapeHtml(v.days)}</div>
                  <div class="fp-visa-rule">${escapeHtml(v.rule)}</div>
                </article>
              `).join('')}
            </section>
          ` : ''}
          ${livingSurvival.length > 0 ? `
            <section class="fp-living-grid" style="margin-bottom:14px;">
              ${livingSurvival.map((lv) => `
                <article class="fp-living-card">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:5px;">
                    <strong style="font-size:0.85rem;color:var(--text-main);">${lv.icon} ${escapeHtml(lv.title)}</strong>
                    <span class="fp-zone-tag">${escapeHtml(lv.tag)}</span>
                  </div>
                  <div style="font-size:0.75rem;color:var(--text-secondary);line-height:1.52;">${escapeHtml(lv.desc)}</div>
                </article>
              `).join('')}
            </section>
          ` : ''}
          ${longStaySteps.length > 0 ? `
            <div class="fp-section-heading-row" style="margin-top:6px;">
              <div class="fp-feed-title">💳 外國人長住台灣 ＆ 就業金卡 5 步實戰攻略</div>
              <div class="fp-panel-sub">涵蓋就業金卡／數位遊牧簽證、統一證號開戶、租屋簽約、駕照互惠免試換發與 183 天稅務規則</div>
            </div>
            <section class="fp-longstay-grid" style="margin-bottom:18px;">
              ${longStaySteps.map((st) => `
                <article class="fp-longstay-card">
                  <div class="fp-longstay-head">
                    <span class="fp-longstay-step">${escapeHtml(st.step || '')}</span>
                    <strong>${st.icon} ${escapeHtml(st.title)}</strong>
                  </div>
                  <div class="fp-longstay-desc">${escapeHtml(st.desc)}</div>
                </article>
              `).join('')}
            </section>
          ` : ''}
        ` : ''}

        <!-- 區塊 6.5：全台清真 (Halal) ＆ 穆斯林友善旅遊／祈禱室指南 -->
        ${halalGuide ? `
          <div class="fp-section-heading-row fp-deep-section-anchor" id="fpDeepSec_halal">
            <div class="fp-feed-title">🕌 全台清真 (Halal) ＆ 穆斯林友善旅遊／祈禱室指南</div>
            <div class="fp-panel-sub">專為佔全台外僑 33.8% 之印尼社群及馬來西亞、新加坡、中東穆斯林旅人整理</div>
          </div>
          <section class="fp-panel" style="padding:14px 16px;margin-bottom:18px;">
            <div class="fp-honest-note" style="margin-bottom:12px;">
              🌙 ${escapeHtml(halalGuide.summary)}
            </div>
            <div class="fp-halal-grid">
              ${halalGuide.prayerRooms.map((pr) => {
                const gmUrl = sanitizeHttpUrl(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${pr.name} ${pr.area}`)}`);
                return `
                  <article class="fp-halal-card">
                    <div class="fp-halal-top">
                      <strong>🕌 ${escapeHtml(pr.name)}</strong>
                      <a class="fp-zone-link" href="${escapeHtml(gmUrl)}" target="_blank" rel="noopener noreferrer">🗺️ 導航</a>
                    </div>
                    <div class="fp-halal-meta">📍 ${escapeHtml(pr.area)} ‧ 🚇 ${escapeHtml(pr.station)}</div>
                    <div class="fp-halal-note">${escapeHtml(pr.note)}</div>
                  </article>
                `;
              }).join('')}
            </div>
            ${Array.isArray(halalGuide.halalFoodHubs) && halalGuide.halalFoodHubs.length > 0 ? `
              <div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--fp-hairline);">
                <div style="font-size:0.75rem;font-weight:800;color:var(--text-muted);margin-bottom:6px;">🍽️ 全台指標清真認證餐廳 ＆ 穆斯林友善商圈：</div>
                <div class="fp-zone-tags">
                  ${halalGuide.halalFoodHubs.map((hub) => `<span class="fp-zone-tag is-food">☪️ ${escapeHtml(hub)}</span>`).join('')}
                </div>
              </div>
            ` : ''}
          </section>
        ` : ''}

        <!-- 區塊 7：即時在台外僑英文活動／媒體頭條 ＋ 台灣年度 10 大外籍高峰節慶行事曆 -->
        <div class="fp-section-heading-row fp-deep-section-anchor" id="fpDeepSec_events">
          <div class="fp-feed-title">🎉 即時在台外僑現場活動 ＆ 英文在台文化旅遊頭條（自動繁中翻譯）</div>
          <div class="fp-panel-sub">來源：Focus Taiwan 中央社英文、Taipei Times、Forumosa 在台活動（已自動剔除過期活動與政治雜訊）</div>
        </div>
        <section class="fp-briefing-grid">
          ${briefings.length > 0 ? briefings.map((b) => `
            <a class="fp-briefing-card fp-focusable" href="${escapeHtml(sanitizeHttpUrl(b.url))}" target="_blank" rel="noopener noreferrer">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
                <span class="fp-zone-tag">${escapeHtml(b.kindLabel || '在台動態')}</span>
                <span style="font-size:0.7rem;color:var(--text-muted);">${escapeHtml(b.source)} ‧ ${escapeHtml(formatRelativeTime(Date.parse(b.createdAt)))}</span>
              </div>
              ${b.titleZh ? `<div style="font-weight:800;font-size:0.86rem;color:var(--text-main);line-height:1.42;">🇹🇼 ${escapeHtml(b.titleZh)}</div>` : ''}
              <div style="font-size:0.77rem;color:var(--text-secondary);line-height:1.45;">${escapeHtml(b.title)}</div>
            </a>
          `).join('') : '<div class="fp-honest-note">正在同步最新在台英文活動與文化旅遊頭條...</div>'}
        </section>

        <div class="fp-section-heading-row">
          <div class="fp-feed-title">📅 台灣年度 10 大外國旅客湧入高峰節慶與大型活動行事曆</div>
          <div class="fp-panel-sub">系統依目前台灣月份自動置頂「🔥 本月進行中」與「⏳ 下月登場」外籍客流高峰事件</div>
        </div>
        <section class="fp-fest-grid">
          ${fests.map((f) => `
            <article class="fp-fest-card is-${escapeHtml(f.status || 'later')}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
                <span class="fp-heat-badge is-${f.status === 'now' ? 'hot' : (f.status === 'soon' ? 'warm' : 'cool')}">${escapeHtml(f.statusLabel)}</span>
                <span class="fp-zone-tag">${escapeHtml(f.impact)}</span>
              </div>
              <div style="font-weight:800;font-size:0.88rem;color:var(--text-main);line-height:1.38;">${escapeHtml(f.name)}</div>
              <div style="font-size:0.74rem;color:var(--text-muted);">📍 ${escapeHtml(f.region)} ‧ 主力客源：${escapeHtml(f.countries)}</div>
              <div style="font-size:0.76rem;color:var(--text-secondary);line-height:1.5;">${escapeHtml(f.desc)}</div>
            </article>
          `).join('')}
        </section>

        <!-- 區塊 8：在台外國人緊急支援熱線（一鍵撥打＋複製）＋ 10 大客源國駐台辦事處名錄 -->
        ${(guide.length > 0 || embassies.length > 0) ? `
          <div class="fp-section-heading-row fp-deep-section-anchor" id="fpDeepSec_guide">
            <div class="fp-feed-title">☎️ 在台外國人緊急救援撥打、7 語免費熱線 ＆ 10 國駐台辦事處名錄</div>
            <div class="fp-panel-sub">點擊「📞 立即撥打」於手機直接開啟撥號畫面，或點「📋 複製號碼」快速轉傳給在台外國友人</div>
          </div>
          ${guide.length > 0 ? `
            <section class="fp-guide-grid">
              ${guide.map((g) => {
                const cleanTel = String(g.phone || '').replace(/[^0-9+*#-]/g, '');
                return `
                  <article class="fp-guide-card">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:5px;flex-wrap:wrap;">
                      <strong style="font-size:0.86rem;color:var(--text-main);">${g.icon} ${escapeHtml(g.title)}</strong>
                      <span class="fp-status-pill is-on">${escapeHtml(g.badge)}</span>
                    </div>
                    <div style="font-size:0.76rem;color:var(--text-secondary);line-height:1.52;">${escapeHtml(g.desc)}</div>
                    ${cleanTel ? `
                      <div class="fp-guide-actions">
                        <a class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" href="tel:${escapeHtml(cleanTel)}">📞 立即撥打 ${escapeHtml(g.phone)}</a>
                        <button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="copy-hotline" data-phone="${escapeHtml(g.phone)}" data-label="${escapeHtml(g.title)}">📋 複製號碼</button>
                      </div>
                    ` : ''}
                  </article>
                `;
              }).join('')}
            </section>
          ` : ''}
          ${embassies.length > 0 ? `
            <div class="fp-section-heading-row" style="margin-top:6px;">
              <div class="fp-feed-title">🏛️ 10 大客源國駐台辦事處／代表部急難救助名錄（護照遺失與領務專線）</div>
              <div class="fp-panel-sub">涵蓋美、日、韓、泰、越、印、菲、星、英、歐盟駐台機構，附最近捷運站與一鍵撥號</div>
            </div>
            <section class="fp-embassy-grid">
              ${embassies.map((em) => {
                const cleanTel = String(em.phone || '').replace(/[^0-9+*#-]/g, '');
                const gmUrl = sanitizeHttpUrl(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${em.country} ${em.area}`)}`);
                return `
                  <article class="fp-embassy-card">
                    <div class="fp-embassy-head">
                      <strong>${escapeHtml(em.flag)} ${escapeHtml(em.country)}</strong>
                    </div>
                    <div class="fp-embassy-meta">📍 ${escapeHtml(em.area)}</div>
                    <div class="fp-embassy-meta">🚇 ${escapeHtml(em.station)}</div>
                    <div class="fp-embassy-note">${escapeHtml(em.note)}</div>
                    <div class="fp-guide-actions">
                      ${cleanTel ? `<a class="fp-btn fp-btn-sm fp-btn-primary fp-focusable" tabindex="0" href="tel:${escapeHtml(cleanTel)}">📞 ${escapeHtml(em.phone)}</a>` : ''}
                      ${cleanTel ? `<button type="button" class="fp-btn fp-btn-sm fp-focusable" tabindex="0" data-fp-action="copy-hotline" data-phone="${escapeHtml(em.phone)}" data-label="${escapeHtml(em.country)}">📋 複製</button>` : ''}
                      <a class="fp-btn fp-btn-sm fp-focusable" tabindex="0" href="${escapeHtml(gmUrl)}" target="_blank" rel="noopener noreferrer">🗺️ 地圖</a>
                    </div>
                  </article>
                `;
              }).join('')}
            </section>
          ` : ''}
        ` : ''}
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
    handleBackNavigation: () => controller.handleBackNavigation(),
    getActiveSubView: () => controller.activeSubView || 'overview',
    switchSubView: (viewId, opts) => controller.switchSubView(viewId, opts),
    refresh: () => controller.loadFeed(true),
    loadData: (force = false) => controller.loadFeed(Boolean(force)),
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
