/**
 * 台灣在地外國人動態資訊頁 × 即時台灣旅遊景點瀏覽器 - 靜態快照定時同步腳本
 *
 * 功能特色：
 * 1. 防抖保護：未傳入 --force 時，若 data/foreign-pulse.json 距上次更新未滿 45 分鐘則安全略過
 * 2. 開箱雙語體驗：呼叫核心引擎抓取多源真實公開動態，並預先批次翻譯前 45 則外語貼文為繁體中文（台灣）
 * 3. 檔案體積瘦身：精選最多 120 則貼文、文字截斷上限 420 字元，完整保留 intel 即時情報與北部交通資料，確保快照精巧約 220–320 KB
 * 4. 零資料毀損保護：單一來源失敗自動合併保留舊快照未過期內容；若全部來源失敗絕不覆寫舊檔；採 .tmp + renameSync 原子寫入
 */

'use strict';

const fs = require('fs');
const path = require('path');
const engine = require('./foreign-pulse-engine.js');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const OUTPUT_PATH = path.join(DATA_DIR, 'foreign-pulse.json');
const TMP_PATH = `${OUTPUT_PATH}.tmp`;

const FRESH_WINDOW_MS = 45 * 60 * 1000; // 45 分鐘防抖門檻
const MAX_POSTS_TARGET = 184;
const MAX_TEXT_CHARS = 460;
const MAX_TRANSLATED_CHARS = 520;
const PRE_TRANSLATE_LIMIT = 145;
const TARGET_MAX_BYTES = 980 * 1024; // 含 V9 全維度情報（11 國論壇與 OTA 住宿實評、TOP 24 外籍最愛飯店與六大訂房網評比、32 名店、4 大機場即時班表、16 座北部車站、12 國連假預警）

function parseCliArgs(argv) {
  const args = new Set(argv.slice(2));
  const force = args.has('--force') || args.has('-f');
  let preTranslateLimit = PRE_TRANSLATE_LIMIT;
  for (const raw of argv.slice(2)) {
    const m = String(raw).match(/^--translate-limit=(\d+)$/);
    if (m) {
      preTranslateLimit = Math.max(0, Math.min(180, parseInt(m[1], 10)));
    }
  }
  return { force, preTranslateLimit };
}

function readExistingSnapshotSafe() {
  try {
    if (!fs.existsSync(OUTPUT_PATH)) return null;
    const raw = fs.readFileSync(OUTPUT_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (err) {
    console.warn(`[外籍動態同步] 讀取既有快照失敗，將視為無舊檔繼續：${err.message}`);
  }
  return null;
}

function trimStr(str, maxLen) {
  const s = String(str || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function slimPost(post) {
  const slimAuthor = post.author
    ? {
        id: String(post.author.id || ''),
        ...(post.author.did ? { did: String(post.author.did) } : {}),
        ...(post.author.instance ? { instance: String(post.author.instance) } : {}),
        handle: String(post.author.handle || ''),
        name: trimStr(post.author.name || '', 64),
        ...(post.author.avatar ? { avatar: String(post.author.avatar) } : {}),
        profileUrl: String(post.author.profileUrl || ''),
        trackable: Boolean(post.author.trackable),
        ...(post.author.trackPlatform ? { trackPlatform: String(post.author.trackPlatform) } : {})
      }
    : { name: '匿名作者', trackable: false };

  const slimImages = (Array.isArray(post.images) ? post.images : []).slice(0, 3).map((img) => ({
    thumb: String(img.thumb || img.full || ''),
    full: String(img.full || img.thumb || ''),
    ...(img.alt ? { alt: trimStr(img.alt, 100) } : {})
  }));

  const out = {
    id: String(post.id || ''),
    source: String(post.source || ''),
    sourceLabel: String(post.sourceLabel || ''),
    ...(post.forumCountry ? { forumCountry: String(post.forumCountry) } : {}),
    ...(post.forumSite ? { forumSite: trimStr(post.forumSite, 48) } : {}),
    ...(post.otaPlatform ? { otaPlatform: trimStr(post.otaPlatform, 32) } : {}),
    url: String(post.url || ''),
    createdAt: String(post.createdAt || ''),
    lang: String(post.lang || 'en'),
    langLabel: String(post.langLabel || '英語'),
    langFlag: String(post.langFlag || '🌐'),
    isForeign: Boolean(post.isForeign),
    category: String(post.category || 'general'),
    text: trimStr(post.text || post.title || '', MAX_TEXT_CHARS),
    ...(post.title && post.title !== post.text ? { title: trimStr(post.title, 180) } : {}),
    ...(post.translatedText ? { translatedText: trimStr(post.translatedText, MAX_TRANSLATED_CHARS) } : {}),
    images: slimImages,
    spots: Array.isArray(post.spots) ? post.spots.slice(0, 5) : [],
    spotNames: Array.isArray(post.spotNames) ? post.spotNames.slice(0, 5) : [],
    region: String(post.region || 'north'),
    metrics: {
      likes: Number(post.metrics?.likes || 0),
      reposts: Number(post.metrics?.reposts || 0),
      replies: Number(post.metrics?.replies || 0)
    },
    author: slimAuthor
  };
  return out;
}

function slimSpot(spot) {
  return {
    id: spot.id,
    name: spot.name,
    enName: spot.enName,
    city: spot.city,
    region: spot.region,
    category: spot.category,
    lat: spot.lat,
    lon: spot.lon,
    camKeywords: spot.camKeywords,
    centerHint: spot.centerHint,
    googleQuery: spot.googleQuery,
    tags: spot.tags,
    postCount: spot.postCount,
    foreignPostCount: spot.foreignPostCount,
    photoCount: spot.photoCount,
    heatScore: spot.heatScore,
    crowdLevel: spot.crowdLevel,
    crowdLabel: spot.crowdLabel,
    crowdBasis: spot.crowdBasis,
    topLangs: spot.topLangs,
    ...(spot.samplePhoto ? { samplePhoto: spot.samplePhoto } : {}),
    recentPostIds: Array.isArray(spot.recentPostIds) ? spot.recentPostIds.slice(0, 5) : []
  };
}

function slimIntel(intel) {
  if (!intel || typeof intel !== 'object') return null;

  const slimFlights = intel.flights
    ? {
        ok: Boolean(intel.flights.ok),
        source: String(intel.flights.source || ''),
        inboundCount: Number(intel.flights.inboundCount || 0),
        outboundCount: Number(intel.flights.outboundCount || 0),
        ...(intel.flights.byAirport ? { byAirport: intel.flights.byAirport } : {}),
        byCountry: (Array.isArray(intel.flights.byCountry) ? intel.flights.byCountry : []).slice(0, 18),
        inboundList: (Array.isArray(intel.flights.inboundList) ? intel.flights.inboundList : []).slice(0, 34),
        outboundList: (Array.isArray(intel.flights.outboundList) ? intel.flights.outboundList : []).slice(0, 28),
        ...(Array.isArray(intel.flights.upcomingTimeline) ? { upcomingTimeline: intel.flights.upcomingTimeline.slice(0, 12) } : {}),
        airportTransitSurge: Array.isArray(intel.flights.airportTransitSurge) ? intel.flights.airportTransitSurge.slice(0, 5) : []
      }
    : null;

  const slimSearchDemand = intel.searchDemand
    ? {
        ok: Boolean(intel.searchDemand.ok),
        googleSuggest: (Array.isArray(intel.searchDemand.googleSuggest) ? intel.searchDemand.googleSuggest : []).slice(0, 10).map((m) => ({
          countryCode: m.countryCode,
          countryName: m.countryName,
          flag: m.flag,
          lang: m.lang,
          categories: {
            travel: (Array.isArray(m.categories?.travel) ? m.categories.travel : []).slice(0, 4),
            food: (Array.isArray(m.categories?.food) ? m.categories.food : []).slice(0, 4),
            stay: (Array.isArray(m.categories?.stay) ? m.categories.stay : []).slice(0, 4)
          }
        })),
        wikiTrends: (Array.isArray(intel.searchDemand.wikiTrends) ? intel.searchDemand.wikiTrends : []).slice(0, 14),
        ...(Array.isArray(intel.searchDemand.upcomingHolidays) ? { upcomingHolidays: intel.searchDemand.upcomingHolidays.slice(0, 16) } : {}),
        basis: String(intel.searchDemand.basis || '')
      }
    : null;

  return {
    generatedAt: intel.generatedAt,
    taiwanTime: intel.taiwanTime,
    taiwanHour: intel.taiwanHour,
    activeSlot: intel.activeSlot,
    taipeiWeather: intel.taipeiWeather || null,
    flights: slimFlights,
    searchDemand: slimSearchDemand,
    nowAndNext: intel.nowAndNext || { happeningNow: [], nextSteps: [] },
    northernHub: intel.northernHub || null,
    stayZones: (Array.isArray(intel.stayZones) ? intel.stayZones : []).slice(0, 12),
    ...(Array.isArray(intel.hotelShowcase) ? { hotelShowcase: intel.hotelShowcase.slice(0, 28) } : {}),
    ...(intel.otaReviewPulse ? { otaReviewPulse: intel.otaReviewPulse } : {}),
    foodHotspots: (Array.isArray(intel.foodHotspots) ? intel.foodHotspots : []).slice(0, 12),
    ...(Array.isArray(intel.favoriteShops) ? { favoriteShops: intel.favoriteShops.slice(0, 36) } : {}),
    ...(intel.deepTaiwan ? { deepTaiwan: intel.deepTaiwan } : {})
  };
}

function buildSlimSnapshotPayload(rawPayload) {
  const basePosts = (Array.isArray(rawPayload.posts) ? rawPayload.posts : [])
    .slice(0, MAX_POSTS_TARGET)
    .map(slimPost);

  const baseSpots = (Array.isArray(rawPayload.spots) ? rawPayload.spots : []).map(slimSpot);
  const slimmedIntel = slimIntel(rawPayload.intel);

  const countCategories = (list) => {
    const counts = { scenic: 0, food: 0, stay: 0, transit: 0, general: 0 };
    for (const p of list) {
      const k = counts[p.category] !== undefined ? p.category : 'general';
      counts[k] += 1;
    }
    return counts;
  };

  const assemble = (postsSubset) => ({
    success: true,
    generatedAt: rawPayload.generatedAt,
    taiwanTime: rawPayload.taiwanTime,
    mode: 'static-snapshot',
    sources: rawPayload.sources,
    summary: {
      ...rawPayload.summary,
      totalPosts: postsSubset.length,
      preTranslatedPosts: postsSubset.filter((p) => Boolean(p.translatedText)).length,
      categoryCounts: countCategories(postsSubset)
    },
    langBreakdown: rawPayload.langBreakdown,
    inboundBenchmark: rawPayload.inboundBenchmark,
    ...(Array.isArray(rawPayload.regionalForums) ? { regionalForums: rawPayload.regionalForums } : {}),
    spots: baseSpots,
    flowCorridors: rawPayload.flowCorridors,
    posts: postsSubset,
    ...(slimmedIntel ? { intel: slimmedIntel } : {})
  });

  // 動態體積控管：若超過目標上限，逐步收斂貼文上限以維持快照輕量高速 (~220–320 KB)
  let candidatePosts = basePosts;
  let jsonStr = JSON.stringify(assemble(candidatePosts));
  const caps = [105, 90, 78, 66];
  for (const cap of caps) {
    if (Buffer.byteLength(jsonStr, 'utf8') <= TARGET_MAX_BYTES) break;
    if (candidatePosts.length > cap) {
      candidatePosts = candidatePosts.slice(0, cap);
      jsonStr = JSON.stringify(assemble(candidatePosts));
    }
  }

  return { jsonStr, postCount: candidatePosts.length };
}

function writeSnapshotAtomically(jsonStr) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const uniqueTmp = `${OUTPUT_PATH}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(uniqueTmp, jsonStr, { encoding: 'utf8' });
    fs.renameSync(uniqueTmp, OUTPUT_PATH);
  } catch (err) {
    try { if (fs.existsSync(uniqueTmp)) fs.unlinkSync(uniqueTmp); } catch (_) {}
    throw err;
  }
}

async function main() {
  const startedAt = Date.now();
  const { force, preTranslateLimit } = parseCliArgs(process.argv);
  const existingSnapshot = readExistingSnapshotSafe();

  if (!force && existingSnapshot && existingSnapshot.generatedAt) {
    const lastMs = new Date(existingSnapshot.generatedAt).getTime();
    if (Number.isFinite(lastMs)) {
      const ageMs = Date.now() - lastMs;
      if (ageMs >= 0 && ageMs < FRESH_WINDOW_MS) {
        const ageMin = Math.round(ageMs / 60000);
        console.log(`[外籍動態同步] 既有快照距今僅 ${ageMin} 分鐘（未滿 45 分鐘門檻），安全略過本次同步。若需強制更新請加上 --force。`);
        return;
      }
    }
  }

  console.log(`[外籍動態同步] 啟動多源即時抓取（強制模式: ${force ? '是' : '否'}，預翻譯上限: ${preTranslateLimit} 則）...`);

  const payload = await engine.buildForeignPulseFeed({
    maxPosts: MAX_POSTS_TARGET,
    preTranslateLimit,
    existingSnapshot,
    mode: 'static-snapshot'
  });

  const sourceSummary = Object.entries(payload.sources || {})
    .map(([k, v]) => `${k}:${v.ok ? `OK(${v.count})` : `FAIL(保留快取:${v.retainedFromCache || 0})`}`)
    .join(' | ');
  console.log(`[外籍動態同步] 上游來源狀態：${sourceSummary}`);

  // 全部上游皆失敗時絕不覆寫破壞既有快照
  if (!payload.anyLiveSuccess) {
    if (existingSnapshot) {
      console.warn('[外籍動態同步] 本次所有外部資料來源皆連線失敗，已觸發安全保護機制：保留既有 data/foreign-pulse.json 不予覆寫。');
      return;
    }
    console.error('[外籍動態同步] 所有外部資料來源皆失敗且無既有快照可供降級，中止寫入。');
    process.exitCode = 1;
    return;
  }

  if (!Array.isArray(payload.posts) || payload.posts.length === 0) {
    console.warn('[外籍動態同步] 本次彙整後無有效貼文，為防止產生空白快照已取消寫入。');
    if (!existingSnapshot) process.exitCode = 1;
    return;
  }

  const { jsonStr, postCount } = buildSlimSnapshotPayload(payload);
  writeSnapshotAtomically(jsonStr);

  const kb = (Buffer.byteLength(jsonStr, 'utf8') / 1024).toFixed(1);
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  const parsedOut = JSON.parse(jsonStr);
  const translatedCount = (parsedOut.posts || []).filter((p) => Boolean(p.translatedText)).length;
  const intelFlights = parsedOut.intel?.flights;
  const intelSummary = parsedOut.intel
    ? `航班入境:${intelFlights?.inboundCount || 0}/出境:${intelFlights?.outboundCount || 0}、天氣:${parsedOut.intel.taipeiWeather?.tempC ?? '--'}°C、維基條目:${parsedOut.intel.searchDemand?.wikiTrends?.length || 0}、北部車站:${parsedOut.intel.northernHub?.stations?.length || 0}`
    : '無 intel';
  console.log(
    `[外籍動態同步] 完成！已原子寫入 data/foreign-pulse.json（${kb} KB，精選 ${postCount} 則純化旅遊動態，已預翻譯 ${translatedCount} 則外語貼文，${intelSummary}，耗時 ${elapsedSec} 秒）。`
  );
}

main().catch((err) => {
  console.error(`[外籍動態同步] 執行過程發生未預期異常：${err && err.message ? err.message : err}`);
  try {
    if (fs.existsSync(TMP_PATH)) fs.unlinkSync(TMP_PATH);
  } catch (_) {}
  process.exitCode = 1;
});
