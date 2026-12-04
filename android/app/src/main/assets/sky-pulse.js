'use strict';

/**
 * ============================================================================
 * 台灣天空飛機 × 國際郵輪靠港 × 演唱會散場爆量預警 (Sky & Surge Radar V2)
 * ----------------------------------------------------------------------------
 * 核心升級：
 * - 自動分辨本機 Node 伺服器 / GitHub Pages / Android WebView（離線快照＋雲端同步，零 404 空轉）
 * - 前端即時重算郵輪與演唱會倒數（每 60 秒與載入時依台灣時間即時刷新，杜絕離線快照過期）
 * - 真實 Leaflet 戰術地圖：防手機捲動黑洞（預設鎖定滑頁＋一鍵解鎖拖曳）、Zoom 分層簡化、無重複重載底圖
 * - 全物件多層鑽取詳情彈窗（#spDetailModal ＋ 返回堆疊 ＋ 焦點還原 ＋ Android 返回鍵支援）
 * - 正確呼叫主站 `app.openModalView(camId)` 就地開窗播放周邊即時監視器
 * ============================================================================
 */
(function initSkyPulseApp() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const REMOTE_PAGES_SNAPSHOT = 'https://janede0214.github.io/taiwan-neighborhood-monitor/data/sky-pulse.json';
  const REMOTE_RAW_SNAPSHOT = 'https://raw.githubusercontent.com/JaneDe0214/taiwan-neighborhood-monitor/main/data/sky-pulse.json';
  const AIRPORT_RADIUS_KM = 60;
  const TAIWAN_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;

  function detectRuntimeEnv() {
    const loc = window.location || {};
    const host = String(loc.hostname || '').toLowerCase();
    const proto = String(loc.protocol || '').toLowerCase();
    const isAndroidApp = Boolean(window.AndroidBridge) || host === 'appassets.androidplatform.net';
    const isGithubPages = /github\.io$/i.test(host);
    const isLocalNode = /^https?:$/i.test(proto) && !isAndroidApp && !isGithubPages &&
      (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(host));
    return { isAndroidApp, isGithubPages, isLocalNode };
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeNum(val, fallback = 0) {
    if (val === null || val === undefined || val === '') return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  }

  function haversineKmClient(lat1, lon1, lat2, lon2) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function safeExternalUrl(url) {
    const s = String(url || '').trim();
    if (/^https?:\/\//i.test(s)) return s;
    return '';
  }

  function fmtNum(n) {
    return Number.isFinite(Number(n)) ? Number(n).toLocaleString('en-US') : '—';
  }

  function fmtTaiwanTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    try {
      return d.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Asia/Taipei' });
    } catch (_) {
      return d.toTimeString().slice(0, 8);
    }
  }

  function fmtTaiwanDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    } catch (_) {
      const tw = new Date(d.getTime() + TAIWAN_TZ_OFFSET_MS);
      return tw.toISOString().slice(0, 10);
    }
  }

  function getTaiwanNowParts(nowMs = Date.now()) {
    const tw = new Date(nowMs + TAIWAN_TZ_OFFSET_MS);
    const y = tw.getUTCFullYear();
    const m = String(tw.getUTCMonth() + 1).padStart(2, '0');
    const d = String(tw.getUTCDate()).padStart(2, '0');
    const hh = String(tw.getUTCHours()).padStart(2, '0');
    const mm = String(tw.getUTCMinutes()).padStart(2, '0');
    return { dateStr: `${y}-${m}-${d}`, clockStr: `${hh}:${mm}` };
  }

  function parseTwMidnightMs(dateStr) {
    const m = String(dateStr || '').match(/(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return NaN;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0) - TAIWAN_TZ_OFFSET_MS;
  }

  function twDayDiff(dateStr, nowMs) {
    const t1 = parseTwMidnightMs(dateStr);
    const t0 = parseTwMidnightMs(getTaiwanNowParts(nowMs).dateStr);
    if (!Number.isFinite(t1) || !Number.isFinite(t0)) return 0;
    return Math.round((t1 - t0) / 86400000);
  }

  function formatBerthLabel(berth) {
    const raw = String(berth || '').trim();
    if (!raw) return '旅客碼頭';
    if (/(碼頭|中心|港區)$/.test(raw)) return raw;
    return `${raw}碼頭`;
  }

  function computeCruisePeakDayClient(arrivals) {
    const byDate = new Map();
    for (const c of (Array.isArray(arrivals) ? arrivals : [])) {
      const key = String(c?.arrivalDate || '').trim();
      if (!key) continue;
      const prev = byDate.get(key) || { date: key, passengers: 0, shipCount: 0 };
      prev.passengers += safeNum(c.estPassengers, 0);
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

  function computeEventDispersalProgress(ev, nowMs = Date.now()) {
    const startMs = safeNum(ev?.startMs, 0);
    const endMs = safeNum(ev?.endMs, startMs ? startMs + 150 * 60000 : 0);
    const dispStart = endMs - 15 * 60000;
    const dispEnd = endMs + 55 * 60000;
    if (!startMs || !endMs) {
      return { pct: 12, tone: 'idle', label: '📅 排程預警：留意開演前 60 分與散場尖峰', statusTag: '預告' };
    }
    if (nowMs >= dispStart && nowMs <= dispEnd) {
      const pct = Math.min(100, Math.max(76, Math.round(76 + ((nowMs - dispStart) / Math.max(1, dispEnd - dispStart)) * 24)));
      const remMin = Math.max(1, Math.round((dispEnd - nowMs) / 60000));
      return {
        pct,
        tone: 'dispersing',
        label: `🔴 散場爆量高峰中 · 預計約 ${remMin} 分鐘後緩解`,
        statusTag: '散場尖峰'
      };
    }
    if (nowMs >= startMs && nowMs < dispStart) {
      const pct = Math.min(75, Math.max(36, Math.round(36 + ((nowMs - startMs) / Math.max(1, dispStart - startMs)) * 39)));
      const toDispMin = Math.max(1, Math.round((dispStart - nowMs) / 60000));
      return {
        pct,
        tone: 'ongoing',
        label: `🟠 演出進行中 · 距離散場爆量約 ${toDispMin} 分鐘`,
        statusTag: '開演中'
      };
    }
    if (nowMs >= startMs - 120 * 60000 && nowMs < startMs) {
      const pct = Math.min(35, Math.max(8, Math.round(8 + ((nowMs - (startMs - 120 * 60000)) / (120 * 60000)) * 27)));
      const toStartMin = Math.max(1, Math.round((startMs - nowMs) / 60000));
      return {
        pct,
        tone: 'ingress',
        label: `🟡 進場車潮湧入中 · ${toStartMin} 分鐘後開演（散場 ${ev.dispersalWindow || ''}）`,
        statusTag: '進場中'
      };
    }
    const hrsUntil = Math.max(1, Math.round((startMs - nowMs) / 3600000));
    const countdownHint = hrsUntil < 24
      ? `距開演約 ${hrsUntil} 小時`
      : `距開演約 ${Math.max(1, Math.round(hrsUntil / 24))} 天`;
    return {
      pct: hrsUntil < 24 ? 14 : 6,
      tone: 'upcoming',
      label: `⏳ ${countdownHint} · 預估散場尖峰 ${ev.dispersalWindow || '開演後約 2.5 小時'}`,
      statusTag: hrsUntil < 24 ? '今日預警' : '近期檔期'
    };
  }

  function formatIcsUtcStamp(ms) {
    const d = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  }

  function escapeIcsText(raw) {
    return String(raw || '')
      .replace(/\\/g, '\\\\')
      .replace(/\r?\n/g, '\\n')
      .replace(/,/g, '\\,')
      .replace(/;/g, '\\;');
  }

  function buildIcsCalendarEvent({ uid, title, startMs, endMs, location, description, alarmMinBefore = 60 }) {
    const nowStamp = formatIcsUtcStamp(Date.now());
    const safeStart = Number.isFinite(Number(startMs)) && Number(startMs) > 0 ? Number(startMs) : Date.now() + 3600000;
    const safeEnd = (Number.isFinite(Number(endMs)) && Number(endMs) > safeStart) ? Number(endMs) : (safeStart + 2 * 3600000);
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Shuangpu Monitor//Taiwan Sky & Event Surge Radar//ZH-TW',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'BEGIN:VEVENT',
      `UID:${String(uid || 'sp-' + Date.now()).replace(/[^A-Za-z0-9_.-]/g, '_')}@shuangpu.local`,
      `DTSTAMP:${nowStamp}`,
      `DTSTART:${formatIcsUtcStamp(safeStart)}`,
      `DTEND:${formatIcsUtcStamp(safeEnd)}`,
      `SUMMARY:${escapeIcsText(title)}`,
      `LOCATION:${escapeIcsText(location)}`,
      `DESCRIPTION:${escapeIcsText(description)}`,
      'BEGIN:VALARM',
      `TRIGGER:-PT${Math.max(10, Number(alarmMinBefore) || 60)}M`,
      'ACTION:DISPLAY',
      `DESCRIPTION:${escapeIcsText('雙埔海空散場預警：' + title)}`,
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR'
    ];
    return lines.join('\r\n') + '\r\n';
  }

  function saveIcsCalendarFile(icsContent, fileName, toastLabel) {
    const safeFile = String(fileName || 'taiwan-radar-event.ics').replace(/[^A-Za-z0-9_.-]/g, '_');
    if (window.AndroidBridge && typeof window.AndroidBridge.saveTextFile === 'function') {
      try {
        if (window.AndroidBridge.saveTextFile(icsContent, safeFile, 'text/calendar')) {
          if (typeof window.showToast === 'function') {
            window.showToast(`📅 已儲存行事曆提醒至「下載」資料夾：${toastLabel || safeFile}`, 'success', 4200);
          }
          return true;
        }
      } catch (_) {}
    }
    try {
      const blob = new Blob([icsContent], { type: 'text/calendar;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = safeFile;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      if (typeof window.showToast === 'function') {
        window.showToast(`📅 已下載行事曆檔案（含提前 60 分鐘提醒）：${toastLabel || safeFile}`, 'success', 4200);
      }
      return true;
    } catch (_) {
      if (typeof window.showToast === 'function') {
        window.showToast('瀏覽器不支援下載行事曆檔案', 'warning');
      }
      return false;
    }
  }

  function planeColorFor(a) {
    if (a.isHeli) return '#10b981';
    if (a.isMilitary) return '#f59e0b';
    if (a.isCargo) return '#a78bfa';
    if (a.phase === 'approach' || a.phase === 'low') return '#22d3ee';
    if (a.phase === 'climb') return '#fb923c';
    if (a.phase === 'ground') return '#94a3b8';
    return '#60a5fa';
  }

  function buildPlaneSvgHtml(a) {
    const color = planeColorFor(a);
    const rot = safeNum(a.track, 0);
    const rawTag = String(a.iataFlightNo || a.callsign || '');
    const tag = escapeHtml(rawTag);
    const isCruise = a.phase === 'cruise' && !a.isNearQingpu && !a.isOverTaipei;
    // 加入深色外描邊，確保淺色地圖底圖與海面上藍/青色航機依然高對比清晰可見
    return `<div class="sp-plane-wrap ${isCruise ? 'is-cruise' : ''}" title="${escapeHtml(`${a.flag || '✈️'} ${rawTag} ${a.airline || ''} · ${a.phaseLabel || ''}`)}">
      <svg class="sp-plane-svg" viewBox="0 0 24 24" style="transform:rotate(${rot}deg);" fill="${color}" stroke="#0f172a" stroke-width="1.15" stroke-linejoin="round">
        <path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z"/>
      </svg>
      <span class="sp-plane-tag">${tag}</span>
    </div>`;
  }

  const VENUE_SHORT_LABELS = {
    'taipei-dome': '臺北大巨蛋',
    'kaohsiung-national-stadium': '高雄世運',
    'taipei-arena': '臺北小巨蛋',
    'taoyuan-qingpu-hub': '青埔 A19 球場',
    'kaohsiung-arena': '高雄巨蛋',
    'linkou-arena': '林口體育館',
    'tainex': '南港展覽館',
    'tmc-taipei': '臺北北流',
    'kmc-kaohsiung': '高雄高流',
    'ntch-taipei': '兩廳院',
    'weiwuying-kaohsiung': '衛武營',
    'ntt-taichung': '臺中歌劇院'
  };

  const SkyPulseController = {
    mounted: false,
    loading: false,
    data: null,
    dataSourceMode: 'snapshot', // 'live-api' | 'cloud-snapshot' | 'offline-asset'
    _lastFetchCompletedAt: 0,
    subView: 'overview',
    mapLayerFilter: 'all',
    skyFilter: 'all',
    skySort: 'recommended', // recommended | lowest | nearest | fastest
    skyQuery: '',
    cruisePortFilter: 'all',
    eventFilter: 'all',
    eventSort: 'soonest', // soonest | crowd
    eventQuery: '',
    autoTrack: true,
    mapDragUnlocked: false,

    _pollTimer: null,
    _rehydrateTimer: null,
    _invalidateTimer: null,
    _searchTimer: null,
    _composing: false,
    _loadToken: 0,
    _aircraftToken: 0,
    _mapInitToken: 0,
    _loadAbort: null,
    _aircraftAbort: null,
    _pendingMapFocus: null,
    _savedMapView: null,
    _map: null,
    _tileLayer: null,
    _planeLayer: null,
    _portLayer: null,
    _venueLayer: null,
    _navResizeObserver: null,
    _modalHistory: [],
    _currentModalEntry: null,
    _lastFocusEl: null,
    _delegated: false,

    getActiveSubView() {
      return this.subView || 'overview';
    },

    setSubView(sub) {
      const valid = ['overview', 'sky', 'cruise', 'events'];
      this.subView = valid.includes(sub) ? sub : 'overview';
      this.render();
      if (window.monitorApp && typeof window.monitorApp.syncUrlQueryState === 'function') {
        try { window.monitorApp.syncUrlQueryState(); } catch (_) {}
      }
    },

    closeActiveModal() {
      const ov = document.getElementById('spDetailModal');
      if (ov && ov.classList.contains('active')) {
        this.closeDetailModal();
        return true;
      }
      return false;
    },

    handleBackNavigation() {
      const ov = document.getElementById('spDetailModal');
      if (ov && ov.classList.contains('active')) {
        if (this._modalHistory.length > 0) {
          this._popModalHistory();
        } else {
          this.closeDetailModal();
        }
        return true;
      }
      if (this.mounted && this.subView !== 'overview') {
        this.setSubView('overview');
        return true;
      }
      return false;
    },

    // 供 Android TV 遙控器頻道上下鍵切換 4 個子分頁（避免背景偷跑主站 changePage）
    stepSubView(delta) {
      if (!this.mounted) return;
      const order = ['overview', 'sky', 'cruise', 'events'];
      const curIdx = Math.max(0, order.indexOf(this.subView));
      const nextIdx = (curIdx + (delta >= 0 ? 1 : -1) + order.length) % order.length;
      this.setSubView(order[nextIdx]);
    },

    onAppForeground() {
      if (!this.mounted) return;
      if (!this.data) {
        this.loadData(false);
        return;
      }
      const env = detectRuntimeEnv();
      const sinceLastFetchMs = this._lastFetchCompletedAt ? (Date.now() - this._lastFetchCompletedAt) : Infinity;
      const snapMs = Date.parse(this.data.generatedAt || this.data.sky?.updatedAt || '');
      const ageMs = Number.isFinite(snapMs) ? (Date.now() - snapMs) : Infinity;
      // 靜態快照環境下若 5 分鐘內已拉取過，避免因快照 generatedAt 較舊而在每次切回前景重複打網路
      const shouldRefetchFull = env.isLocalNode
        ? (ageMs >= 15 * 60000 && sinceLastFetchMs >= 2 * 60000)
        : (sinceLastFetchMs >= 5 * 60000 && ageMs >= 15 * 60000);
      if (shouldRefetchFull) {
        this.loadData(false);
        return;
      }
      this._rehydrateLiveTimings(this.data);
      if (env.isLocalNode) {
        this._refreshAircraftLive();
      } else {
        this._applyLiveDomPartialUpdate();
      }
    },

    _syncRefreshButtonUi() {
      const btn = document.getElementById('spRefreshBtn');
      if (!btn) return;
      btn.disabled = Boolean(this.loading);
      btn.classList.toggle('is-loading', Boolean(this.loading));
      btn.textContent = this.loading ? '⏳ 同步中...' : '🔄 即時同步';
    },

    _formatCruiseKpiHint(cruise) {
      const c = cruise || {};
      const peakStr = c.peakDayPassengers > 0
        ? `單日尖峰 ${fmtNum(c.peakDayPassengers)} 人${c.peakDayDate ? `（${String(c.peakDayDate).slice(5)}）` : ''}`
        : `累計預估 ${fmtNum(safeNum(c.totalEstPassengers, 0))} 人`;
      const tail = c.dockedNowCount
        ? ` ‧ ⚓ ${fmtNum(c.dockedNowCount)} 艘在港中`
        : ` ‧ 總計 ${fmtNum(safeNum(c.totalEstPassengers, 0))} 人`;
      return `${peakStr}${tail}`;
    },

    _applyLiveDomPartialUpdate() {
      if (!this.mounted || !this.data) return;
      const sky = this.data.sky || {};
      const cruise = this.data.cruise || {};
      const events = this.data.events || {};
      const alerts = Array.isArray(this.data.alerts) ? this.data.alerts : [];
      const setText = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };

      setText('spKpiSkyVal', `${fmtNum(safeNum(sky.totalInTaiwanFir, 0))} 架`);
      setText('spKpiSkyHint', `青埔空中 ${fmtNum(safeNum(sky.nearQingpuCount, 0))} 架 ‧ 進場 ${fmtNum(safeNum(sky.approachingCount, 0))} 架 ‧ ${fmtTaiwanTime(sky.updatedAt)}`);
      setText('spKpiCruiseVal', `${fmtNum(safeNum(cruise.upcomingCount, 0))} 航次`);
      setText('spKpiCruiseHint', this._formatCruiseKpiHint(cruise));
      setText('spKpiEventsVal', `${fmtNum(safeNum(events.totalUpcoming, 0))} 場`);
      setText('spKpiEventsHint', `${events.surgeNowCount ? `🔥 現正進／散場 ${fmtNum(events.surgeNowCount)} 場` : `今日 ${fmtNum(safeNum(events.todayCount, 0))} 場`} ‧ 萬人巨蛋級 ${fmtNum(safeNum(events.megaUpcomingCount, 0))} 場`);
      setText('spKpiAlertsVal', `${fmtNum(alerts.length)} 則警報`);
      setText('spKpiClockHint', `台灣時間 ${this.data.taiwanClock || fmtTaiwanTime(this.data.generatedAt)} ‧ 點擊地圖物件看詳情`);
      setText('spBadgeOverview', `${fmtNum(alerts.length)} 警訊`);
      setText('spBadgeSky', `${fmtNum(safeNum(sky.totalInTaiwanFir, 0))} 架`);
      setText('spBadgeCruise', `${fmtNum(safeNum(cruise.upcomingCount, 0))} 航次`);
      setText('spBadgeEvents', `${fmtNum(safeNum(events.totalUpcoming, 0))} 場`);

      const activeTag = document.activeElement?.tagName;
      const isTyping = this._composing || activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';

      if (this.subView === 'overview') {
        const alertWrap = document.getElementById('spAlertsWrap');
        if (alertWrap) alertWrap.innerHTML = this._renderAlertsCardsHtml();
        if (this._map) this._updateMapMarkers();
      } else if (this.subView === 'sky') {
        const listEl = document.getElementById('spSkyListWrap');
        if (listEl && !isTyping && !listEl.contains(document.activeElement)) {
          listEl.innerHTML = this._renderSkyCardsHtml();
        }
      } else if (this.subView === 'events') {
        const listEl = document.getElementById('spEventListWrap');
        if (listEl && !isTyping && !listEl.contains(document.activeElement)) {
          listEl.innerHTML = this._renderEventCardsHtml(this._getFilteredEvents());
        }
      } else if (this.subView === 'cruise' && !isTyping && !document.getElementById('spDetailModal')?.classList.contains('active')) {
        const subBody = document.getElementById('spSubViewBody');
        if (subBody && !subBody.contains(document.activeElement)) {
          subBody.innerHTML = this._renderCruiseViewHtml();
        }
      }
    },

    mount(initialSub) {
      const sec = document.getElementById('skyPulseSection');
      if (!sec) return;
      if (initialSub && ['overview', 'sky', 'cruise', 'events'].includes(initialSub)) {
        this.subView = initialSub;
      }
      this.mounted = true;
      this._composing = false;
      this._ensureModalDom();
      this._bindDelegatedEvents(sec);
      this._bindTopNavStickyOffset();

      if (!this.data) {
        this.renderLoading(sec);
        this.loadData(false);
      } else {
        this._rehydrateLiveTimings(this.data);
        this.render();
        if (detectRuntimeEnv().isLocalNode) this._refreshAircraftLive();
      }
      this._startTimers();
    },

    unmount() {
      this.mounted = false;
      this.loading = false;
      this._composing = false;
      this._mapInitToken += 1;
      this._stopTimers();
      if (this._mapRafId) { cancelAnimationFrame(this._mapRafId); this._mapRafId = null; }
      if (this._loadAbort) { try { this._loadAbort.abort(); } catch (_) {} this._loadAbort = null; }
      if (this._aircraftAbort) { try { this._aircraftAbort.abort(); } catch (_) {} this._aircraftAbort = null; }
      if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null; }
      if (this._navResizeObserver) { try { this._navResizeObserver.disconnect(); } catch (_) {} this._navResizeObserver = null; }
      this.closeDetailModal(true);
      this._destroyMap();
    },

    _bindTopNavStickyOffset() {
      const sec = document.getElementById('skyPulseSection');
      const topNav = document.querySelector('.top-nav');
      if (!sec || !topNav) return;
      const syncH = () => {
        const h = Math.ceil(topNav.getBoundingClientRect().height || 54);
        sec.style.setProperty('--sp-sticky-top', `${Math.max(44, h)}px`);
      };
      syncH();
      if (typeof ResizeObserver !== 'undefined') {
        if (this._navResizeObserver) { try { this._navResizeObserver.disconnect(); } catch (_) {} }
        this._navResizeObserver = new ResizeObserver(syncH);
        this._navResizeObserver.observe(topNav);
      }
    },

    _startTimers() {
      this._stopTimers();
      if (!this.mounted) return;
      const env = detectRuntimeEnv();
      // 僅於本機 Node 伺服器啟動 15 秒即時 ADS-B 輪詢（徹底消除 Android WebView / GitHub Pages 無效 404 空轉）
      if (env.isLocalNode && this.autoTrack) {
        this._pollTimer = setInterval(() => {
          if (!this.mounted || document.hidden || !this.autoTrack) return;
          if (this.subView === 'overview' || this.subView === 'sky') {
            this._refreshAircraftLive();
          }
        }, 15000);
      }
      // 全環境每 60 秒依客戶端台灣時間重算郵輪在港狀態與演唱會散場倒數，並採局部更新不打斷輸入／捲動
      this._rehydrateTimer = setInterval(() => {
        if (!this.mounted || document.hidden || !this.data) return;
        this._rehydrateLiveTimings(this.data);
        this._applyLiveDomPartialUpdate();
      }, 60000);
    },

    _stopTimers() {
      if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = null; }
      if (this._rehydrateTimer) { clearInterval(this._rehydrateTimer); this._rehydrateTimer = null; }
    },

    // ------------------------------------------------------------------------
    // 前端即時狀態重算引擎（離線與 GitHub Pages 快照亦永遠準確）
    // ------------------------------------------------------------------------
    _rehydrateLiveTimings(data) {
      if (!data || typeof data !== 'object') return;
      const nowMs = Date.now();
      const tw = getTaiwanNowParts(nowMs);
      data.taiwanClock = `${tw.dateStr} ${tw.clockStr}`;

      // 1. 郵輪狀態即時重算
      if (data.cruise && Array.isArray(data.cruise.arrivals)) {
        const nextArr = [];
        for (const c of data.cruise.arrivals) {
          const arrMs = safeNum(c.arrivalMs, 0);
          const depMs = safeNum(c.departureMs, arrMs + 10 * 3600000);
          if (arrMs && nowMs > depMs) continue; // 已離港自動過濾
          let status = c.status;
          let statusLabel = c.statusLabel;
          let priority = c.priority || 40;
          if (arrMs && nowMs >= arrMs && nowMs <= depMs) {
            const remMin = Math.max(0, Math.round((depMs - nowMs) / 60000));
            const depHint = remMin < 60 ? `約 ${remMin} 分鐘後離港` : `約 ${Math.round(remMin / 60)} 小時後離港`;
            status = 'docked'; statusLabel = `⚓ 現正靠泊在港中（${depHint}）`; priority = 100;
          } else if (arrMs) {
            const diffDays = twDayDiff(c.arrivalDate, nowMs);
            if (diffDays <= 0) {
              const remMin = Math.max(1, Math.round((arrMs - nowMs) / 60000));
              const etaStr = remMin < 60
                ? `約 ${remMin} 分鐘後`
                : `約 ${(remMin / 60).toFixed(remMin < 180 ? 1 : 0).replace(/\.0$/, '')} 小時後`;
              status = 'today'; statusLabel = `🚨 今日 ${c.arrivalTime || ''} 靠港（${etaStr}）`; priority = 90;
            } else if (diffDays === 1) {
              status = 'tomorrow'; statusLabel = `🔥 明日 ${c.arrivalTime || ''} 靠港`; priority = 80;
            } else if (diffDays <= 7) {
              status = 'soon'; statusLabel = `🚢 ${diffDays} 天後靠港（${String(c.arrivalDate || '').slice(5)}）`; priority = 70 - diffDays;
            } else {
              status = 'upcoming'; statusLabel = `📅 ${String(c.arrivalDate || '').slice(5)} 靠港`; priority = 40;
            }
          }
          nextArr.push({ ...c, status, statusLabel, priority });
        }
        nextArr.sort((a, b) => safeNum(b.priority, 0) - safeNum(a.priority, 0) || safeNum(a.arrivalMs, 0) - safeNum(b.arrivalMs, 0));
        data.cruise.arrivals = nextArr;
        data.cruise.upcomingCount = nextArr.length;
        data.cruise.dockedNowCount = nextArr.filter((x) => x.status === 'docked').length;
        data.cruise.totalEstPassengers = nextArr.reduce((s, x) => s + safeNum(x.estPassengers, 0), 0);
        const peak = computeCruisePeakDayClient(nextArr);
        data.cruise.peakDayDate = peak.peakDayDate;
        data.cruise.peakDayPassengers = peak.peakDayPassengers;
        data.cruise.peakDayShipCount = peak.peakDayShipCount;
        if (Array.isArray(data.cruise.ports)) {
          data.cruise.ports = data.cruise.ports.map((p) => {
            const list = nextArr.filter((c) => c.portId === p.id);
            const pPeak = computeCruisePeakDayClient(list);
            return {
              ...p,
              upcomingCount: list.length,
              estPassengersSum: list.reduce((s, x) => s + safeNum(x.estPassengers, 0), 0),
              peakDayDate: pPeak.peakDayDate,
              peakDayPassengers: pPeak.peakDayPassengers,
              peakDayShipCount: pPeak.peakDayShipCount,
              nextShip: list[0] ? {
                id: list[0].id, shipName: list[0].shipName, arrivalDate: list[0].arrivalDate,
                arrivalTime: list[0].arrivalTime, estPassengers: list[0].estPassengers,
                status: list[0].status, statusLabel: list[0].statusLabel
              } : null
            };
          });
        }
      }

      // 2. 演唱會與展演階段即時重算
      if (data.events && Array.isArray(data.events.events)) {
        const nextEvs = [];
        for (const ev of data.events.events) {
          const startMs = safeNum(ev.startMs, 0);
          const endMs = safeNum(ev.endMs, startMs ? startMs + 150 * 60000 : 0);
          if (endMs && nowMs > endMs + 55 * 60000) continue; // 已結束自動過濾
          let phase = ev.phase;
          let phaseLabel = ev.phaseLabel;
          let surgeNow = false;
          let priority = ev.priority || 40;
          if (startMs) {
            if (nowMs >= endMs - 15 * 60000 && nowMs <= endMs + 55 * 60000) {
              phase = 'dispersing'; phaseLabel = '🔴 正在散場爆量中！'; surgeNow = true; priority = 125;
            } else if (nowMs >= startMs && nowMs < endMs - 15 * 60000) {
              const mins = Math.max(5, Math.round((endMs - nowMs) / 60000));
              phase = 'ongoing'; phaseLabel = `🟠 開演中（約 ${mins} 分後散場爆量）`; surgeNow = true; priority = 115;
            } else if (nowMs >= startMs - 120 * 60000 && nowMs < startMs) {
              const mins = Math.max(1, Math.round((startMs - nowMs) / 60000));
              phase = 'ingress'; phaseLabel = `🟡 進場人潮湧入中（${mins} 分後開演）`; surgeNow = true; priority = 105;
            } else {
              const diffDays = twDayDiff(ev.dateStr, nowMs);
              if (diffDays <= 0) {
                phase = 'today'; phaseLabel = `⚡ 今日 ${ev.startTime || ''} 開演 → 預估 ${ev.estDispersalTime || ''} 散場`; priority = 95;
              } else if (diffDays === 1) {
                phase = 'tomorrow'; phaseLabel = `🔥 明日 ${ev.startTime || ''} 開演`; priority = 85;
              } else if (diffDays <= 14) {
                phase = 'soon'; phaseLabel = `📅 ${diffDays} 天後開演（${String(ev.dateStr || '').slice(5)}）`; priority = 72 - diffDays;
              } else {
                phase = 'upcoming'; phaseLabel = `🗓️ ${ev.dateStr || ''} 場次`; priority = 48;
              }
            }
          }
          nextEvs.push({ ...ev, phase, phaseLabel, surgeNow, priority });
        }
        nextEvs.sort((a, b) => {
          if (safeNum(b.priority, 0) !== safeNum(a.priority, 0)) return safeNum(b.priority, 0) - safeNum(a.priority, 0);
          if (safeNum(a.startMs, 0) !== safeNum(b.startMs, 0)) return safeNum(a.startMs, 0) - safeNum(b.startMs, 0);
          return safeNum(b.estCrowd, 0) - safeNum(a.estCrowd, 0);
        });
        data.events.events = nextEvs;
        data.events.totalUpcoming = nextEvs.length;
        data.events.surgeNowCount = nextEvs.filter((e) => e.surgeNow).length;
        data.events.todayCount = nextEvs.filter((e) => e.dateStr === tw.dateStr).length;
        data.events.megaUpcomingCount = nextEvs.filter((e) => safeNum(e.estCrowd, 0) >= 10000).length;
        if (Array.isArray(data.events.venues)) {
          data.events.venues = data.events.venues.map((v) => {
            const ve = nextEvs.filter((e) => e.venueId === v.id);
            const active = ve.find((e) => e.surgeNow) || ve[0] || null;
            return {
              ...v,
              upcomingCount: ve.length,
              surgeNow: Boolean(ve.some((e) => e.surgeNow)),
              nextEvent: active ? {
                id: active.id, title: active.title, dateStr: active.dateStr,
                startTime: active.startTime, dispersalWindow: active.dispersalWindow,
                phase: active.phase, phaseLabel: active.phaseLabel
              } : null
            };
          });
        }
      }

      // 3. 同步重建即時戰情警報（確保點擊 targetId 皆有效存在）
      const alerts = [];
      for (const ev of (data.events?.events || []).filter((e) => e.surgeNow || e.phase === 'today').slice(0, 3)) {
        alerts.push({
          level: ev.phase === 'dispersing' ? 'critical' : (ev.surgeNow ? 'warn' : 'info'),
          type: 'event',
          targetId: ev.id,
          icon: ev.phase === 'dispersing' ? '🚨' : '🎤',
          title: `${ev.venueName}：${ev.phaseLabel}`,
          detail: `${ev.title}（預估 ${fmtNum(ev.estCrowd)} 人 ‧ 散場尖峰 ${ev.dispersalWindow || ''} ‧ 影響 ${ev.primaryStation || ''}）`
        });
      }
      for (const c of (data.cruise?.arrivals || []).slice(0, 2)) {
        const clockSpan = c.arrivalDate === c.departureDate
          ? `${c.arrivalTime || ''}–${c.departureTime || ''}`
          : `${String(c.arrivalDate || '').slice(5)} ${c.arrivalTime || ''}～${String(c.departureDate || '').slice(5)} ${c.departureTime || ''}`;
        alerts.push({
          level: c.status === 'docked' || c.surgeLevel === 'extreme' ? 'warn' : 'info',
          type: 'cruise',
          targetId: c.id,
          icon: '🚢',
          title: `${c.portName} ${c.statusLabel}：${c.shipName}`,
          detail: `${c.mode || ''}（${c.berth || ''} ‧ ${clockSpan} ‧ 約 ${fmtNum(c.estPassengers)} 人），外溢：${(c.spilloverSpots || []).slice(0, 3).join('／')}`
        });
      }
      const planes = Array.isArray(data.sky?.aircraft) ? data.sky.aircraft : [];
      if (planes.length > 0) {
        const skyUpdMs = Date.parse(data.sky?.updatedAt || '');
        const isStaleSky = Number.isFinite(skyUpdMs) && (nowMs - skyUpdMs) > 15 * 60000;
        const focus = planes.find((a) => a.phase === 'approach' && safeNum(a.distToAirportKm, 999) <= 70) ||
          planes.find((a) => a.isNearQingpu) || planes[0];
        alerts.push({
          level: isStaleSky ? 'info' : 'live',
          type: 'aircraft',
          targetId: focus.hex,
          icon: '✈️',
          title: isStaleSky
            ? `台灣空域快照（${fmtTaiwanTime(data.sky?.updatedAt)} 偵測 ${planes.length} 架航機 ‧ 青埔 ${safeNum(data.sky?.nearQingpuCount, 0)} 架）`
            : `台灣空域即時偵測 ${planes.length} 架航機（青埔空中 ${safeNum(data.sky?.nearQingpuCount, 0)} 架 ‧ 進場降落 ${safeNum(data.sky?.approachingCount, 0)} 架）`,
          detail: `重點追蹤：${focus.flag || '✈️'} ${focus.iataFlightNo || focus.callsign} ${focus.airline || ''}（${focus.phaseLabel || ''} ‧ 高度 ${focus.altFt !== null ? `${fmtNum(focus.altFt)} ft` : '低空'} ‧ 距 ${focus.nearestAirportName || ''} ${safeNum(focus.distToAirportKm, 0)} km）`
        });
      }
      const megaNext = (data.events?.events || []).find((e) => !e.surgeNow && e.phase !== 'today' && safeNum(e.estCrowd, 0) >= 10000);
      if (megaNext) {
        alerts.push({
          level: 'info',
          type: 'event',
          targetId: megaNext.id,
          icon: '🏟️',
          title: `近期萬人爆量預告：${String(megaNext.dateStr || '').slice(5)} ${megaNext.venueName}`,
          detail: `${megaNext.title}（${fmtNum(megaNext.estCrowd)} 人 ‧ 預估散場 ${megaNext.dispersalWindow || ''}）`
        });
      }
      data.alerts = alerts;
    },

    // ------------------------------------------------------------------------
    // 資料載入（單調 Token + AbortController + Android／GitHub Pages 雲端最新快照）
    // ------------------------------------------------------------------------
    async loadData(forceRefresh = false) {
      const token = ++this._loadToken;
      if (this._loadAbort) { try { this._loadAbort.abort(); } catch (_) {} }
      const ctrl = new AbortController();
      this._loadAbort = ctrl;
      this.loading = true;
      this._syncRefreshButtonUi();

      const env = detectRuntimeEnv();
      const cacheBust = forceRefresh ? Date.now() : Math.floor(Date.now() / 60000);
      let loaded = null;
      let mode = 'offline-asset';

      // 每次嘗試獨立建立 AbortController（單站逾時絕不短殺後續備援與離線快照）；外層 unmount/重載中止則立即連帶取消
      const tryFetchJson = async (url, timeoutMs) => {
        if (ctrl.signal.aborted) return null;
        const perTryCtrl = new AbortController();
        const onOuterAbort = () => { try { perTryCtrl.abort(); } catch (_) {} };
        ctrl.signal.addEventListener('abort', onOuterAbort, { once: true });
        const timer = setTimeout(() => { try { perTryCtrl.abort(); } catch (_) {} }, timeoutMs);
        try {
          const r = await fetch(url, { signal: perTryCtrl.signal, cache: 'no-store' });
          if (!r.ok) return null;
          const j = await r.json();
          return (j && (j.sky || j.cruise || j.events)) ? j : null;
        } catch (_) {
          return null;
        } finally {
          clearTimeout(timer);
          try { ctrl.signal.removeEventListener('abort', onOuterAbort); } catch (_) {}
        }
      };

      // 1. 本機 Node 伺服器：優先直連即時 API
      if (env.isLocalNode && !ctrl.signal.aborted) {
        loaded = await tryFetchJson(`/api/sky-pulse/overview${forceRefresh ? '?refresh=1' : ''}`, 11000);
        if (loaded) mode = 'live-api';
      }

      // 2. Android App 或 GitHub Pages：優先拉取最新雲端快照（避免 Android 卡在舊 APK 資產）
      if (!loaded && !ctrl.signal.aborted && (env.isAndroidApp || env.isGithubPages)) {
        loaded = await tryFetchJson(`${REMOTE_PAGES_SNAPSHOT}?t=${cacheBust}`, 7500);
        if (loaded) mode = 'cloud-snapshot';
        if (!loaded && !ctrl.signal.aborted) {
          loaded = await tryFetchJson(`${REMOTE_RAW_SNAPSHOT}?t=${cacheBust}`, 7500);
          if (loaded) mode = 'cloud-snapshot';
        }
      }

      // 3. 最後退回同源本機靜態快照（零斷網白屏）
      if (!loaded && !ctrl.signal.aborted) {
        loaded = await tryFetchJson(`data/sky-pulse.json?t=${cacheBust}`, 6000);
        if (loaded) mode = env.isGithubPages ? 'cloud-snapshot' : 'offline-asset';
      }

      if (token !== this._loadToken || !this.mounted) return;
      this.loading = false;
      this._syncRefreshButtonUi();

      if (loaded) {
        this._lastFetchCompletedAt = Date.now();
        this.dataSourceMode = mode;
        this._rehydrateLiveTimings(loaded);
        this.data = loaded;
        this.render();
      } else if (this.data) {
        // 手動重整失敗時絕不摧毀既有畫面，保留現有資料並以非破壞性 Toast 提示
        if (typeof window.showToast === 'function') {
          window.showToast('即時雷達連線暫時忙碌，已保留目前畫面資料', 'warning');
        }
      } else {
        const sec = document.getElementById('skyPulseSection');
        if (sec && this.mounted) {
          sec.innerHTML = `<div class="sp-panel"><div class="sp-empty-box">⚠️ 暫時無法載入海空與散場雷達資料，請點擊下方按鈕重試。<br><br><button type="button" class="sp-btn sp-btn-primary sp-focusable" data-sp-action="refresh">🔄 重新載入</button></div></div>`;
        }
      }
    },

    async _refreshAircraftLive() {
      if (!this.mounted || !detectRuntimeEnv().isLocalNode) return;
      const token = ++this._aircraftToken;
      if (this._aircraftAbort) { try { this._aircraftAbort.abort(); } catch (_) {} }
      const ctrl = new AbortController();
      this._aircraftAbort = ctrl;
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        const r = await fetch('/api/sky-pulse/aircraft', { signal: ctrl.signal, cache: 'no-store' });
        clearTimeout(timer);
        if (!r.ok || token !== this._aircraftToken || !this.mounted) return;
        const j = await r.json();
        if (!j || !j.sky || !Array.isArray(j.sky.aircraft) || !this.data || !this.mounted) return;

        this.data.sky = j.sky;
        this._rehydrateLiveTimings(this.data);

        const kpiEl = document.getElementById('spKpiSkyVal');
        if (kpiEl) kpiEl.textContent = `${fmtNum(j.sky.totalInTaiwanFir)} 架`;
        const kpiSub = document.getElementById('spKpiSkyHint');
        if (kpiSub) kpiSub.textContent = `青埔空中 ${fmtNum(j.sky.nearQingpuCount)} 架 ‧ 進場 ${fmtNum(j.sky.approachingCount)} 架 ‧ 更新 ${fmtTaiwanTime(j.sky.updatedAt)}`;
        const badgeEl = document.getElementById('spBadgeSky');
        if (badgeEl) badgeEl.textContent = `${fmtNum(safeNum(j.sky.totalInTaiwanFir, 0))} 架`;

        if (this.subView === 'overview') {
          if (this._map) this._updateMapMarkers();
          const alertWrap = document.getElementById('spAlertsWrap');
          if (alertWrap) alertWrap.innerHTML = this._renderAlertsCardsHtml();
        } else if (this.subView === 'sky') {
          const pillsWrap = document.getElementById('spSkyPillsWrap');
          if (pillsWrap) pillsWrap.innerHTML = this._renderSkyFilterPillsHtml();
          // 僅於焦點不在航機清單按鈕上時局部刷新卡片，避免操作失焦
          const listEl = document.getElementById('spSkyListWrap');
          if (listEl && !listEl.contains(document.activeElement)) {
            listEl.innerHTML = this._renderSkyCardsHtml();
          }
        }
      } catch (_) {
        clearTimeout(timer);
      }
    },

    renderLoading(sec) {
      sec.innerHTML = `
        <div class="sp-hero">
          <div class="sp-eyebrow"><span class="sp-live-dot"></span>TAIWAN SKY · CRUISE · SURGE RADAR</div>
          <h2 class="sp-hero-title">✈️ 台灣天空飛機 × 國際郵輪靠港 × 演唱會散場爆量預警</h2>
          <p class="sp-hero-sub">正在即時同步台灣空域 ADS-B 航機雷達、臺灣港務公司郵輪船期與全台 12 大場館演唱會散場動態…</p>
        </div>
      `;
    },

    render() {
      const sec = document.getElementById('skyPulseSection');
      if (!sec || !this.mounted) return;
      if (!this.data) { this.renderLoading(sec); return; }

      // 重寫 innerHTML 前保存地圖視角並妥善銷毀舊 Leaflet 實例（徹底消除孤立節點與競態黑屏）
      if (this._map) {
        try {
          const c = this._map.getCenter();
          this._savedMapView = { lat: c.lat, lon: c.lng, zoom: this._map.getZoom() };
        } catch (_) {}
        this._destroyMap();
      }

      const env = detectRuntimeEnv();
      const sky = this.data.sky || {};
      const cruise = this.data.cruise || {};
      const events = this.data.events || {};
      const alerts = Array.isArray(this.data.alerts) ? this.data.alerts : [];
      const hasCritical = alerts.some((a) => a.level === 'critical') || safeNum(events.surgeNowCount, 0) > 0;

      const skyAgeMin = sky.updatedAt ? Math.max(0, Math.round((Date.now() - Date.parse(sky.updatedAt)) / 60000)) : 0;
      const skyIsStale = skyAgeMin >= 15;

      sec.innerHTML = `
        <header class="sp-hero">
          <div class="sp-hero-top">
            <div class="sp-hero-title-wrap">
              <div class="sp-eyebrow">
                <span class="sp-live-dot ${hasCritical ? 'is-warn' : ''}"></span>
                <span>TAIWAN LIVE SKY · CRUISE PORT · CONCERT SURGE RADAR</span>
              </div>
              <h2 class="sp-hero-title">✈️ 台灣海空動態 × 演唱會散場爆量戰情雷達</h2>
              <p class="sp-hero-sub">即時追蹤台灣上空與桃園青埔低空航機、臺灣港務公司官方郵輪靠港登岸人潮，以及臺北大巨蛋／小巨蛋／高雄世運／青埔 A19 演唱會散場疏運預警。</p>
            </div>
            <div class="sp-hero-actions">
              ${env.isLocalNode ? `
                <button id="spAutoTrackBtn" type="button" class="sp-btn sp-focusable ${this.autoTrack ? 'sp-btn-emerald' : ''}" data-sp-action="toggle-autotrack" title="每 15 秒自動更新台灣上空飛機位置">
                  ${this.autoTrack ? '📡 15秒追蹤：開' : '⏸️ 15秒追蹤：關'}
                </button>
              ` : `
                <span class="sp-source-pill ${skyIsStale ? 'is-warn' : ''}">📦 ${this.dataSourceMode === 'cloud-snapshot' ? '雲端即時快照' : '離線快照'}（航機 ${escapeHtml(fmtTaiwanTime(sky.updatedAt))}）</span>
              `}
              <button id="spRefreshBtn" type="button" class="sp-btn sp-btn-primary sp-focusable ${this.loading ? 'is-loading' : ''}" data-sp-action="refresh" ${this.loading ? 'disabled' : ''}>${this.loading ? '⏳ 同步中...' : '🔄 即時同步'}</button>
              <button type="button" class="sp-btn sp-focusable" data-sp-action="jump-foreign">🌍 國際旅人</button>
            </div>
          </div>

          <div class="sp-kpi-grid">
            <button type="button" class="sp-kpi-card sp-focusable ${this.subView === 'sky' ? 'is-active' : ''}" data-sp-action="subview" data-val="sky">
              <span class="sp-kpi-label"><span>✈️ 台灣空域即時航機</span><span>→</span></span>
              <span id="spKpiSkyVal" class="sp-kpi-val is-cyan">${fmtNum(sky.totalInTaiwanFir || 0)} 架</span>
              <span id="spKpiSkyHint" class="sp-kpi-hint">青埔空中 ${fmtNum(sky.nearQingpuCount || 0)} 架 ‧ 進場 ${fmtNum(sky.approachingCount || 0)} 架 ‧ ${escapeHtml(fmtTaiwanTime(sky.updatedAt))}</span>
            </button>
            <button type="button" class="sp-kpi-card sp-focusable ${this.subView === 'cruise' ? 'is-active' : ''}" data-sp-action="subview" data-val="cruise">
              <span class="sp-kpi-label"><span>🚢 國際郵輪靠港預報</span><span>→</span></span>
              <span id="spKpiCruiseVal" class="sp-kpi-val is-emerald">${fmtNum(safeNum(cruise.upcomingCount, 0))} 航次</span>
              <span id="spKpiCruiseHint" class="sp-kpi-hint">${escapeHtml(this._formatCruiseKpiHint(cruise))}</span>
            </button>
            <button type="button" class="sp-kpi-card sp-focusable ${this.subView === 'events' ? 'is-active' : ''}" data-sp-action="subview" data-val="events">
              <span class="sp-kpi-label"><span>🎤 場館演出＆散場預警</span><span>→</span></span>
              <span id="spKpiEventsVal" class="sp-kpi-val ${events.surgeNowCount ? 'is-rose' : 'is-amber'}">${fmtNum(safeNum(events.totalUpcoming, 0))} 場</span>
              <span id="spKpiEventsHint" class="sp-kpi-hint">${events.surgeNowCount ? `🔥 現正進／散場 ${fmtNum(events.surgeNowCount)} 場` : `今日 ${fmtNum(safeNum(events.todayCount, 0))} 場`} ‧ 萬人巨蛋級 ${fmtNum(safeNum(events.megaUpcomingCount, 0))} 場</span>
            </button>
            <button type="button" class="sp-kpi-card sp-focusable ${this.subView === 'overview' ? 'is-active' : ''}" data-sp-action="subview" data-val="overview">
              <span class="sp-kpi-label"><span>🗺️ 全台即時雷達總覽</span><span>→</span></span>
              <span id="spKpiAlertsVal" class="sp-kpi-val ${hasCritical ? 'is-rose' : 'is-cyan'}">${fmtNum(alerts.length)} 則警報</span>
              <span id="spKpiClockHint" class="sp-kpi-hint">台灣時間 ${escapeHtml(this.data.taiwanClock || fmtTaiwanTime(this.data.generatedAt))} ‧ 點擊地圖物件看詳情</span>
            </button>
          </div>

          <div class="sp-source-strip">
            <span class="sp-source-pill">✈️ ${escapeHtml(sky.provider || 'ADSB.lol')}</span>
            <span class="sp-source-pill">🚢 臺灣港務公司官方郵輪網</span>
            <span class="sp-source-pill">🏟️ 臺北小巨蛋官方檔期</span>
            <span class="sp-source-pill">🎼 文化部全國展演 Open Data</span>
            <span class="sp-source-pill">📰 大巨蛋／世運／青埔／林口快訊</span>
            ${skyIsStale ? `<span class="sp-source-pill is-warn">⏳ 航機為 ${fmtNum(skyAgeMin)} 分鐘前快照（郵輪與散場倒數已即時重算）</span>` : ''}
          </div>
        </header>

        <div class="sp-subnav-wrap">
          <nav class="sp-subnav-bar" aria-label="海空與散場雷達子分頁">
            <button type="button" class="sp-subnav-btn sp-focusable ${this.subView === 'overview' ? 'active' : ''}" data-sp-action="subview" data-val="overview">
              <span>🗺️ 全台戰情地圖</span>
              <span id="spBadgeOverview" class="sp-subnav-badge">${fmtNum(alerts.length)} 警訊</span>
            </button>
            <button type="button" class="sp-subnav-btn sp-focusable ${this.subView === 'sky' ? 'active' : ''}" data-sp-action="subview" data-val="sky">
              <span>✈️ 台灣天空飛機</span>
              <span id="spBadgeSky" class="sp-subnav-badge">${fmtNum(safeNum(sky.totalInTaiwanFir, 0))} 架</span>
            </button>
            <button type="button" class="sp-subnav-btn sp-focusable ${this.subView === 'cruise' ? 'active' : ''}" data-sp-action="subview" data-val="cruise">
              <span>🚢 國際郵輪靠港</span>
              <span id="spBadgeCruise" class="sp-subnav-badge">${fmtNum(safeNum(cruise.upcomingCount, 0))} 航次</span>
            </button>
            <button type="button" class="sp-subnav-btn sp-focusable ${this.subView === 'events' ? 'active' : ''}" data-sp-action="subview" data-val="events">
              <span>🎤 演唱會散場預警</span>
              <span id="spBadgeEvents" class="sp-subnav-badge">${fmtNum(safeNum(events.totalUpcoming, 0))} 場</span>
            </button>
          </nav>
        </div>

        <div id="spSubViewBody">
          ${this.subView === 'overview' ? this._renderOverviewHtml() : ''}
          ${this.subView === 'sky' ? this._renderSkyViewHtml() : ''}
          ${this.subView === 'cruise' ? this._renderCruiseViewHtml() : ''}
          ${this.subView === 'events' ? this._renderEventsViewHtml() : ''}
        </div>
      `;

      if (this.subView === 'overview') {
        if (this._mapRafId) cancelAnimationFrame(this._mapRafId);
        this._mapRafId = requestAnimationFrame(() => {
          this._mapRafId = null;
          this._initOrRefreshMap();
        });
      }
    },

    // ------------------------------------------------------------------------
    // 分頁 1：全台戰情總覽地圖
    // ------------------------------------------------------------------------
    _renderAlertsCardsHtml() {
      const alerts = Array.isArray(this.data?.alerts) ? this.data.alerts : [];
      return alerts.map((al) => `
        <button type="button" class="sp-alert-card sp-focusable is-${escapeHtml(al.level || 'info')}"
          data-sp-action="open-alert" data-type="${escapeHtml(al.type || '')}" data-id="${escapeHtml(al.targetId || '')}">
          <div class="sp-alert-title">${escapeHtml(al.icon || '⚡')} ${escapeHtml(al.title)}</div>
          <div class="sp-alert-detail">${escapeHtml(al.detail)}</div>
        </button>
      `).join('');
    },

    _renderOverviewHtml() {
      const alerts = Array.isArray(this.data.alerts) ? this.data.alerts : [];
      const isTouch = Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
      const layerOpts = [
        { id: 'all', label: '🌐 全部圖層' },
        { id: 'sky', label: '✈️ 只看飛機' },
        { id: 'cruise', label: '🚢 只看郵輪港' },
        { id: 'events', label: '🎤 只看 12 爆量場館' }
      ];
      return `
        ${alerts.length ? `<section id="spAlertsWrap" class="sp-alert-grid" aria-label="即時海空與散場戰情警報">${this._renderAlertsCardsHtml()}</section>` : ''}

        <section class="sp-panel" aria-label="台灣即時海空與爆量場館互動雷達地圖">
          <div class="sp-panel-head">
            <div>
              <h3 class="sp-panel-title">🗺️ 台灣即時海空 × 12 大爆量場館戰術雷達圖</h3>
              <div class="sp-panel-sub">全台視角自動精簡標籤免重疊，放大或點擊聚焦按鈕立即展開全部班號與場館；點擊任一目標看詳情與周邊即時鏡頭</div>
            </div>
            <div class="sp-pill-strip" style="flex:0 1 auto;">
              ${layerOpts.map((o) => `
                <button type="button" class="sp-pill sp-focusable ${this.mapLayerFilter === o.id ? 'active' : ''}" data-sp-action="map-layer" data-val="${o.id}">${o.label}</button>
              `).join('')}
            </div>
          </div>

          <div class="sp-toolbar">
            <div class="sp-pill-strip">
              <button type="button" class="sp-btn sp-btn-sm sp-btn-radar-lock sp-focusable" data-sp-action="focus-lowest-approach" title="自動找出目前台灣空域海拔最低的進場飛行中班機並飛至定位">🎯 鎖定最低空進場班機</button>
              <button type="button" class="sp-btn sp-btn-sm sp-focusable" data-sp-action="map-focus" data-lat="23.85" data-lon="121.05" data-zoom="7">🇹🇼 全台視角</button>
              <button type="button" class="sp-btn sp-btn-sm sp-btn-primary sp-focusable" data-sp-action="map-focus" data-lat="25.04" data-lon="121.22" data-zoom="11">🛫 桃園青埔 TPE ＆ A19</button>
              <button type="button" class="sp-btn sp-btn-sm sp-focusable" data-sp-action="map-focus" data-lat="25.05" data-lon="121.55" data-zoom="12">🏙️ 台北大巨蛋／小巨蛋／松山</button>
              <button type="button" class="sp-btn sp-btn-sm sp-focusable" data-sp-action="map-focus" data-lat="25.135" data-lon="121.742" data-zoom="12">⚓ 基隆郵輪港</button>
              <button type="button" class="sp-btn sp-btn-sm sp-focusable" data-sp-action="map-focus" data-lat="22.64" data-lon="120.31" data-zoom="11">🏟️ 高雄世運＆港區</button>
            </div>
          </div>

          <div class="sp-map-wrap">
            <div id="spRadarMap" class="sp-map-box sp-zoom-low${isTouch && !this.mapDragUnlocked ? ' is-touch-locked' : ''}"></div>
            ${isTouch ? `
              <button id="spMapDragToggle" type="button" class="sp-map-lock-hint sp-focusable" data-sp-action="toggle-map-drag">
                ${this.mapDragUnlocked ? '🔓 地圖互動中 · 點此恢復滑頁' : '🔒 已鎖定滑頁 · 點此拖曳地圖'}
              </button>
            ` : ''}
          </div>

          <div class="sp-map-legend">
            <span class="sp-legend-item"><span class="sp-legend-dot" style="background:#22d3ee;"></span>進場降落／低空</span>
            <span class="sp-legend-item"><span class="sp-legend-dot" style="background:#fb923c;"></span>起飛爬升</span>
            <span class="sp-legend-item"><span class="sp-legend-dot" style="background:#60a5fa;"></span>高空巡航</span>
            <span class="sp-legend-item"><span class="sp-legend-dot" style="background:#a78bfa;"></span>貨機</span>
            <span class="sp-legend-item"><span class="sp-legend-dot" style="background:#10b981;"></span>郵輪商港／直升機</span>
            <span class="sp-legend-item"><span class="sp-legend-dot" style="background:#e11d48;"></span>進散場中場館</span>
          </div>
        </section>
      `;
    },

    // ------------------------------------------------------------------------
    // 分頁 2：台灣天空即時飛機雷達（統一 60km 半徑＋排序器＋動態機場鏡頭關鍵字）
    // ------------------------------------------------------------------------
    _getAirportCamKeywords(apCode) {
      const airports = Array.isArray(this.data?.sky?.airports) ? this.data.sky.airports : [];
      const found = airports.find((x) => x.code === apCode);
      if (found && Array.isArray(found.camKeywords) && found.camKeywords.length) {
        return found.camKeywords.join(',');
      }
      return '桃園,台北,機場';
    },

    _getFilteredAircraft() {
      const list = Array.isArray(this.data?.sky?.aircraft) ? this.data.sky.aircraft : [];
      const q = this.skyQuery.trim().toLowerCase();
      const filtered = list.filter((a) => {
        if (this.skyFilter === 'qingpu' && !a.isNearQingpu) return false;
        if (['TPE', 'TSA', 'KHH', 'RMQ'].includes(this.skyFilter) && !(a.nearestAirport === this.skyFilter && safeNum(a.distToAirportKm, 999) <= AIRPORT_RADIUS_KM)) return false;
        if (this.skyFilter === 'approach' && !(a.phase === 'approach' && safeNum(a.distToAirportKm, 999) <= 70)) return false;
        if (this.skyFilter === 'climb' && !(a.phase === 'climb' && safeNum(a.distToAirportKm, 999) <= 70)) return false;
        if (this.skyFilter === 'cargo' && !a.isCargo) return false;
        if (this.skyFilter === 'matched' && !a.routeMatched) return false;
        if (q) {
          const hay = `${a.callsign || ''} ${a.iataFlightNo || ''} ${a.airline || ''} ${a.aircraftType || ''} ${a.aircraftModel || ''} ${a.registration || ''} ${a.nearestAirport || ''} ${a.routeMatched?.remoteName || ''} ${a.routeMatched?.remoteIata || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      if (this.skySort === 'lowest') {
        // 空中低空航機優先於地面靜止滑行機（避免 0 ft 地面機蓋掉低空進場機）
        return [...filtered].sort((a, b) => {
          const ag = a.phase === 'ground' ? 1 : 0;
          const bg = b.phase === 'ground' ? 1 : 0;
          if (ag !== bg) return ag - bg;
          return safeNum(a.altFt, 999999) - safeNum(b.altFt, 999999);
        });
      }
      if (this.skySort === 'nearest') {
        return [...filtered].sort((a, b) => safeNum(a.distToAirportKm, 9999) - safeNum(b.distToAirportKm, 9999));
      }
      if (this.skySort === 'fastest') {
        return [...filtered].sort((a, b) => safeNum(b.speedKmh, 0) - safeNum(a.speedKmh, 0));
      }
      return filtered;
    },

    _renderSkyFilterPillsHtml() {
      const list = Array.isArray(this.data?.sky?.aircraft) ? this.data.sky.aircraft : [];
      const countAp = (code) => list.filter((a) => a.nearestAirport === code && safeNum(a.distToAirportKm, 999) <= AIRPORT_RADIUS_KM).length;
      const filters = [
        { id: 'all', label: `全台灣空域 (${list.length})` },
        { id: 'qingpu', label: `🔥 青埔觀機圈 (${list.filter((a) => a.isNearQingpu).length})` },
        { id: 'matched', label: `🛫 已配對班表 (${list.filter((a) => a.routeMatched).length})` },
        { id: 'TPE', label: `桃機 TPE (${countAp('TPE')})` },
        { id: 'TSA', label: `松山 TSA (${countAp('TSA')})` },
        { id: 'KHH', label: `小港 KHH (${countAp('KHH')})` },
        { id: 'RMQ', label: `台中 RMQ (${countAp('RMQ')})` },
        { id: 'approach', label: `🛬 進場降落 (${list.filter((a) => a.phase === 'approach' && safeNum(a.distToAirportKm, 999) <= 70).length})` },
        { id: 'climb', label: `🛫 起飛爬升 (${list.filter((a) => a.phase === 'climb' && safeNum(a.distToAirportKm, 999) <= 70).length})` },
        { id: 'cargo', label: `📦 貨機 (${list.filter((a) => a.isCargo).length})` }
      ];
      return filters.map((f) => `
        <button type="button" class="sp-pill sp-focusable ${this.skyFilter === f.id ? 'active' : ''}" data-sp-action="sky-filter" data-val="${f.id}">${escapeHtml(f.label)}</button>
      `).join('');
    },

    _renderSkyCardsHtml() {
      const list = this._getFilteredAircraft();
      if (!list.length) {
        return `<div class="sp-empty-box">目前篩選條件下無空中航機，建議切換為「全台灣空域」或清空搜尋關鍵字。</div>`;
      }
      return `
        <div class="sp-card-grid">
          ${list.map((a) => {
            const altStr = a.altFt !== null && a.altFt !== undefined ? `${fmtNum(a.altFt)} ft` : '—';
            const spdStr = a.speedKmh !== null && a.speedKmh !== undefined ? `${fmtNum(a.speedKmh)} km/h` : '—';
            const vr = safeNum(a.vRateFpm, 0);
            const vrStr = a.phase === 'ground' ? '🛑 地面滑行' : (vr > 150 ? `↗ +${vr}` : (vr < -150 ? `↘ ${vr}` : '→ 平飛'));
            const rt = a.routeMatched;
            const lat = safeNum(a.lat, 23.85);
            const lon = safeNum(a.lon, 121.05);
            const camKw = this._getAirportCamKeywords(a.nearestAirport);
            return `
              <article class="sp-item-card ${a.phase === 'approach' || a.phase === 'low' ? 'is-approach' : ''}">
                <div class="sp-card-top">
                  <div>
                    <div class="sp-card-title sp-focusable" tabindex="0" role="button" data-sp-action="open-plane" data-id="${escapeHtml(a.hex)}">
                      ${escapeHtml(a.flag || '✈️')} ${escapeHtml(a.iataFlightNo || a.callsign)} ‧ ${escapeHtml(a.airline || '')}
                    </div>
                    <div class="sp-card-sub">
                      呼號 ${escapeHtml(a.callsign || '')}${a.registration ? ` ‧ 機身 ${escapeHtml(a.registration)}` : ''}${a.aircraftModel ? ` ‧ ${escapeHtml(a.aircraftModel)}` : ''}
                    </div>
                  </div>
                  <span class="sp-badge ${a.isHeli ? 'is-emerald' : a.phase === 'approach' || a.phase === 'low' ? 'is-cyan' : a.phase === 'climb' ? 'is-amber' : a.isCargo ? 'is-violet' : ''}">
                    ${escapeHtml(a.phaseLabel || '')}
                  </span>
                </div>

                ${rt ? `
                  <div class="sp-tip-box">
                    🛫 <strong>命中機場班表</strong>：${rt.dir === 'in'
                      ? `${escapeHtml(rt.remoteName || rt.remoteIata)} (${escapeHtml(rt.remoteIata)}) ➔ ${escapeHtml(rt.twAirport)}`
                      : `${escapeHtml(rt.twAirport)} ➔ ${escapeHtml(rt.remoteName || rt.remoteIata)} (${escapeHtml(rt.remoteIata)})`}
                    ${rt.terminal ? `（${escapeHtml(rt.terminal)}${rt.gate ? ` ${escapeHtml(rt.gate)}門` : ''}）` : ''}
                    ${rt.estimatedTime || rt.scheduledTime ? `‧ ${escapeHtml(rt.estimatedTime || rt.scheduledTime)}` : ''}
                  </div>
                ` : ''}

                <div class="sp-metrics-row">
                  <div class="sp-metric-cell">
                    <div class="sp-metric-k">氣壓高度</div>
                    <div class="sp-metric-v">${escapeHtml(altStr)}</div>
                  </div>
                  <div class="sp-metric-cell">
                    <div class="sp-metric-k">對地航速</div>
                    <div class="sp-metric-v">${escapeHtml(spdStr)}</div>
                  </div>
                  <div class="sp-metric-cell">
                    <div class="sp-metric-k">爬升率 (fpm)</div>
                    <div class="sp-metric-v">${escapeHtml(vrStr)}</div>
                  </div>
                </div>

                <div class="sp-badge-row">
                  <span class="sp-badge">📍 距 ${escapeHtml(a.nearestAirportName || a.nearestAirport)} ${safeNum(a.distToAirportKm, 0)} km</span>
                  <span class="sp-badge">🧭 航向 ${safeNum(a.track, 0)}°</span>
                  ${a.isNearQingpu ? '<span class="sp-badge is-cyan">✨ 桃園青埔觀機圈</span>' : ''}
                  ${a.isOverTaipei ? '<span class="sp-badge is-amber">🏙️ 台北市區上空</span>' : ''}
                  ${a.isMilitary ? '<span class="sp-badge is-amber">🛡️ 軍／公務機</span>' : ''}
                </div>

                <div class="sp-card-actions">
                  <button type="button" class="sp-btn sp-btn-sm sp-btn-primary sp-focusable" data-sp-action="open-plane" data-id="${escapeHtml(a.hex)}">🔎 雷達詳情</button>
                  <button type="button" class="sp-btn sp-btn-sm sp-focusable" data-sp-action="map-focus" data-lat="${lat}" data-lon="${lon}" data-zoom="11" data-jump-map="1">🗺️ 地圖追蹤</button>
                  <button type="button" class="sp-btn sp-btn-sm sp-focusable" data-sp-action="open-cam" data-keywords="${escapeHtml(camKw)}" data-lat="${lat}" data-lon="${lon}">📹 周邊鏡頭</button>
                </div>
              </article>
            `;
          }).join('')}
        </div>
      `;
    },

    _renderSkyFleetStatsHtml() {
      const list = Array.isArray(this.data?.sky?.aircraft) ? this.data.sky.aircraft : [];
      if (!list.length) return '';
      const hubs = [
        { code: 'TPE', label: '桃機 TPE' },
        { code: 'TSA', label: '松山 TSA' },
        { code: 'KHH', label: '小港 KHH' },
        { code: 'RMQ', label: '台中 RMQ' }
      ].map((h) => ({
        ...h,
        count: list.filter((a) => a.nearestAirport === h.code && safeNum(a.distToAirportKm, 999) <= AIRPORT_RADIUS_KM).length
      }));
      const maxHub = Math.max(1, ...hubs.map((h) => h.count));

      const airlineCounts = new Map();
      for (const a of list) {
        const name = String(a.airline || '').trim();
        if (!name || name === '民間／通用航空' || name === '未知航空') continue;
        airlineCounts.set(name, (airlineCounts.get(name) || 0) + 1);
      }
      const topAirlines = Array.from(airlineCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6);

      return `
        <div class="sp-fleet-stats-panel" aria-label="台灣空域機場繁忙度與活躍航空公司統計">
          <div class="sp-fleet-col">
            <div class="sp-fleet-title">🛫 四大機場 60 km 即時繁忙度（點擊快篩）</div>
            <div class="sp-hub-bars">
              ${hubs.map((h) => `
                <button type="button" class="sp-hub-bar-btn sp-focusable ${this.skyFilter === h.code ? 'is-active' : ''}" data-sp-action="sky-filter" data-val="${h.code}">
                  <span class="sp-hub-code">${h.label}</span>
                  <span class="sp-hub-track"><span class="sp-hub-fill" style="width:${Math.max(8, Math.round((h.count / maxHub) * 100))}%;"></span></span>
                  <span class="sp-hub-cnt">${h.count} 架</span>
                </button>
              `).join('')}
            </div>
          </div>
          <div class="sp-fleet-col">
            <div class="sp-fleet-title">🏢 此刻空中主力機隊 Top 6（點擊即時鎖定該航空）</div>
            <div class="sp-airline-chips">
              ${topAirlines.length ? topAirlines.map(([name, cnt]) => {
                const active = this.skyQuery.trim().toLowerCase() === name.toLowerCase();
                return `
                  <button type="button" class="sp-airline-chip sp-focusable ${active ? 'is-active' : ''}" data-sp-action="sky-airline-filter" data-airline="${escapeHtml(name)}">
                    <span>${escapeHtml(name)}</span>
                    <strong>${cnt}</strong>
                  </button>
                `;
              }).join('') : '<span style="font-size:0.74rem;opacity:0.7;">載入航空機隊資料中...</span>'}
            </div>
          </div>
        </div>
      `;
    },

    _renderSkyViewHtml() {
      const sky = this.data.sky || {};
      return `
        <section class="sp-panel">
          <div class="sp-panel-head">
            <div>
              <h3 class="sp-panel-title">✈️ 台灣天空即時 ADS-B 飛機雷達（青埔空中觀機 × 全台進離場）</h3>
              <div class="sp-panel-sub">資料來源：${escapeHtml(sky.provider || 'ADSB.lol')} ‧ 機場周邊篩選半徑統一 ${AIRPORT_RADIUS_KM} km ‧ 支援 11 座台灣本島與離島機場</div>
            </div>
            <button type="button" class="sp-btn sp-btn-sm sp-btn-radar-lock sp-focusable" data-sp-action="focus-lowest-approach" title="立即鎖定目前台灣空域最低空進場班機">🎯 鎖定最低空進場班機</button>
          </div>

          ${this._renderSkyFleetStatsHtml()}

          <div class="sp-toolbar">
            <div id="spSkyPillsWrap" class="sp-pill-strip">
              ${this._renderSkyFilterPillsHtml()}
            </div>
            <select id="spSkySortSelect" class="sp-sort-select sp-focusable" aria-label="航機排序方式">
              <option value="recommended" ${this.skySort === 'recommended' ? 'selected' : ''}>排序：觀機推薦</option>
              <option value="lowest" ${this.skySort === 'lowest' ? 'selected' : ''}>排序：最低高度優先</option>
              <option value="nearest" ${this.skySort === 'nearest' ? 'selected' : ''}>排序：距機場最近</option>
              <option value="fastest" ${this.skySort === 'fastest' ? 'selected' : ''}>排序：對地航速最快</option>
            </select>
            <div class="sp-search-wrap">
              <span class="sp-search-icon" aria-hidden="true">🔍</span>
              <input id="spSkySearchInput" type="search" class="sp-search-input" value="${escapeHtml(this.skyQuery)}" placeholder="搜尋班號／航空／機型（如 星宇、A35、B748）" aria-label="搜尋台灣空域航機" />
              <button type="button" class="sp-search-clear sp-focusable" data-sp-action="clear-sky-search" aria-label="清除搜尋" ${this.skyQuery ? '' : 'hidden'}>×</button>
            </div>
          </div>

          <div id="spSkyListWrap">
            ${this._renderSkyCardsHtml()}
          </div>
        </section>
      `;
    },

    // ------------------------------------------------------------------------
    // 分頁 3：台灣國際郵輪靠港預警（全 7 座商港篩選＋動態港區鏡頭文案＋台灣日期）
    // ------------------------------------------------------------------------
    _renderCruiseViewHtml() {
      const cruise = this.data.cruise || {};
      const arrivals = Array.isArray(cruise.arrivals) ? cruise.arrivals : [];
      const ports = Array.isArray(cruise.ports) ? cruise.ports : [];
      const news = Array.isArray(cruise.news) ? cruise.news : [];
      const filtered = arrivals.filter((c) => this.cruisePortFilter === 'all' || c.portId === this.cruisePortFilter);

      const portOpts = [
        { id: 'all', label: `全部七大商港 (${arrivals.length})` },
        ...ports.map((p) => ({
          id: p.id,
          label: `${p.upcomingCount > 0 ? '⚓ ' : ''}${p.name} (${p.upcomingCount})`
        }))
      ];

      return `
        <section class="sp-panel">
          <div class="sp-panel-head">
            <div>
              <h3 class="sp-panel-title">🚢 臺灣港務公司官方郵輪靠港預報（登岸爆量＆景點外溢預警）</h3>
              <div class="sp-panel-sub">直連臺灣港務公司官方船期預報，前端即時重算靠泊與倒數狀態${cruise.peakDayPassengers > 0 ? ` ‧ 🔥 單日最高同泊 ${fmtNum(cruise.peakDayPassengers)} 人（${escapeHtml(String(cruise.peakDayDate || '').slice(5))}，${fmtNum(cruise.peakDayShipCount || 1)} 艘）` : ''}</div>
            </div>
            <a class="sp-btn sp-btn-sm sp-focusable" href="https://cruise.twport.com.tw/Articles.aspx?a=2587&l=1" target="_blank" rel="noopener noreferrer">🔗 港務公司官方船期表 ↗</a>
          </div>

          <div class="sp-toolbar">
            <div class="sp-pill-strip">
              ${portOpts.map((p) => `
                <button type="button" class="sp-pill sp-focusable ${this.cruisePortFilter === p.id ? 'active' : ''}" data-sp-action="cruise-port" data-val="${escapeHtml(p.id)}">${escapeHtml(p.label)}</button>
              `).join('')}
            </div>
          </div>

          ${filtered.length ? `
            <div class="sp-card-grid is-two">
              ${filtered.map((c) => {
                const tonnageW = (safeNum(c.tonnage, 0) / 10000).toFixed(1);
                const spotHint = (c.spilloverSpots || []).slice(0, 2).join('／') || `${c.portName}周邊`;
                return `
                  <article class="sp-item-card ${c.status === 'docked' ? 'is-docked' : c.surgeLevel === 'extreme' ? 'is-extreme' : 'is-high'}">
                    <div class="sp-card-top">
                      <div>
                        <div class="sp-card-title sp-focusable" tabindex="0" role="button" data-sp-action="open-cruise" data-id="${escapeHtml(c.id)}">
                          🚢 ${escapeHtml(c.shipName)}
                        </div>
                        <div class="sp-card-sub">${escapeHtml(c.cruiseLine || '')} ‧ ${escapeHtml(c.portName || '')} <span class="sp-nowrap">${escapeHtml(formatBerthLabel(c.berth))}</span></div>
                      </div>
                      <span class="sp-badge ${c.status === 'docked' ? 'is-rose' : c.status === 'tomorrow' || c.status === 'today' ? 'is-amber' : 'is-cyan'}">
                        ${escapeHtml(c.statusLabel || '')}
                      </span>
                    </div>

                    <div class="sp-badge-row">
                      <span class="sp-badge ${c.surgeLevel === 'extreme' ? 'is-rose' : 'is-emerald'}">${escapeHtml(c.surgeLabel || '')}</span>
                      <span class="sp-badge">${c.isTransitCall ? '🌍 國際掛靠港（整日岸上觀光）' : '🏠 台灣母港（登離船車潮高峰）'}</span>
                      <span class="sp-badge">⚖️ ${escapeHtml(tonnageW)} 萬噸</span>
                    </div>

                    <div class="sp-metrics-row">
                      <div class="sp-metric-cell">
                        <div class="sp-metric-k">到港時間</div>
                        <div class="sp-metric-v">${escapeHtml(String(c.arrivalDate || '').slice(5))} ${escapeHtml(c.arrivalTime || '')}</div>
                      </div>
                      <div class="sp-metric-cell">
                        <div class="sp-metric-k">離港時間</div>
                        <div class="sp-metric-v">${escapeHtml(String(c.departureDate || '').slice(5))} ${escapeHtml(c.departureTime || '')}</div>
                      </div>
                      <div class="sp-metric-cell">
                        <div class="sp-metric-k">航程（上港→下港）</div>
                        <div class="sp-metric-v">${escapeHtml(c.prevPort || '—')} → ${escapeHtml(c.nextPort || '—')}</div>
                      </div>
                    </div>

                    <div class="sp-tip-box ${c.surgeLevel === 'extreme' ? 'is-warn' : ''}">
                      <strong>外溢熱區提醒</strong>：${escapeHtml(c.highlight || '')}<br>
                      <strong>首波湧入景點</strong>：${escapeHtml((c.spilloverSpots || []).join(' ‧ '))}
                    </div>

                    <div class="sp-card-actions">
                      <button type="button" class="sp-btn sp-btn-sm sp-btn-primary sp-focusable" data-sp-action="open-cruise" data-id="${escapeHtml(c.id)}">🔎 靠港疏運全詳情</button>
                      <button type="button" class="sp-btn sp-btn-sm sp-focusable" data-sp-action="export-cruise-ics" data-id="${escapeHtml(c.id)}" title="匯出標準 .ics 行事曆提醒（含提前 60 分鐘靠港人潮警報）">📅 加入行事曆</button>
                      <button type="button" class="sp-btn sp-btn-sm sp-focusable" data-sp-action="open-cam" data-keywords="${escapeHtml((c.camKeywords || []).join(','))}" data-lat="${safeNum(c.lat, 25.1345)}" data-lon="${safeNum(c.lon, 121.7418)}">📹 看${escapeHtml(c.portName)}／${escapeHtml(spotHint.split('／')[0])}鏡頭</button>
                      <button type="button" class="sp-btn sp-btn-sm sp-focusable" data-sp-action="jump-foreign">🌍 國際旅人</button>
                    </div>
                  </article>
                `;
              }).join('')}
            </div>
          ` : `<div class="sp-empty-box">目前此商港近期暫無官方公告之靠泊船期，您可切換至「全部七大商港」查看近期靠港預報。</div>`}
        </section>

        <section class="sp-panel">
          <div class="sp-panel-head">
            <div>
              <h3 class="sp-panel-title">⚓ 台灣七大郵輪商港交通＆外溢情報總覽</h3>
              <div class="sp-panel-sub">點擊任一港區可展開碼頭接駁、台鐵／輕軌轉乘與靠泊郵輪清單（支援點船名深入鑽取）</div>
            </div>
          </div>
          <div class="sp-card-grid">
            ${ports.map((p) => `
              <article class="sp-item-card ${p.upcomingCount > 0 ? 'is-docked' : ''}">
                <div class="sp-card-top">
                  <div>
                    <div class="sp-card-title sp-focusable" tabindex="0" role="button" data-sp-action="open-port" data-id="${escapeHtml(p.id)}">⚓ ${escapeHtml(p.name)}（${escapeHtml(p.city || '')}）</div>
                    <div class="sp-card-sub">${escapeHtml(p.berths || '')}</div>
                  </div>
                  <span class="sp-badge ${p.upcomingCount > 0 ? 'is-emerald' : ''}">${p.upcomingCount > 0 ? `近期 ${fmtNum(safeNum(p.upcomingCount, 0))} 航次` : '近期無預報'}</span>
                </div>
                ${p.nextShip ? `
                  <div class="sp-tip-box">最近船次：<strong>${escapeHtml(p.nextShip.shipName)}</strong>（${escapeHtml(p.nextShip.statusLabel)} ‧ 約 ${fmtNum(p.nextShip.estPassengers)} 人）${p.peakDayPassengers > 0 ? `<br>單日尖峰：<strong>${fmtNum(p.peakDayPassengers)} 人</strong>（${escapeHtml(String(p.peakDayDate || '').slice(5))}）` : ''}</div>
                ` : `<div class="sp-card-sub">${escapeHtml(p.transitNote || '')}</div>`}
                <div class="sp-card-actions">
                  <button type="button" class="sp-btn sp-btn-sm sp-btn-primary sp-focusable" data-sp-action="open-port" data-id="${escapeHtml(p.id)}">🔎 港區攻略</button>
                  <button type="button" class="sp-btn sp-btn-sm sp-focusable" data-sp-action="map-focus" data-lat="${safeNum(p.lat, 25.13)}" data-lon="${safeNum(p.lon, 121.74)}" data-zoom="12" data-jump-map="1">🗺️ 地圖定位</button>
                </div>
              </article>
            `).join('')}
          </div>
        </section>

        ${news.length ? `
          <section class="sp-panel">
            <div class="sp-panel-head">
              <div>
                <h3 class="sp-panel-title">📰 台灣郵輪港口即時快訊</h3>
                <div class="sp-panel-sub">掌握榮耀號、鑽石公主號、探索星號、挪威翡翠號等大型國際郵輪最新航線與靠港動態</div>
              </div>
            </div>
            <div class="sp-news-list">
              ${news.map((n) => {
                const href = safeExternalUrl(n.url);
                return href ? `
                  <a class="sp-news-item sp-focusable" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">
                    <div class="sp-news-title">${escapeHtml(n.title)}</div>
                    <div class="sp-news-meta"><span>📰 ${escapeHtml(n.source || '')}</span><span>‧</span><span>${escapeHtml(fmtTaiwanDate(n.publishedAt))}</span></div>
                  </a>
                ` : '';
              }).join('')}
            </div>
          </section>
        ` : ''}
      `;
    },

    // ------------------------------------------------------------------------
    // 分頁 4：全台演唱會＆大型賽事散場爆量預警（支援排序＋過濾無效網址）
    // ------------------------------------------------------------------------
    _getFilteredEvents() {
      const list = Array.isArray(this.data?.events?.events) ? this.data.events.events : [];
      const q = this.eventQuery.trim().toLowerCase();
      const filtered = list.filter((ev) => {
        if (this.eventFilter === 'active' && !(ev.surgeNow || ev.phase === 'today' || ev.phase === 'tomorrow')) return false;
        if (this.eventFilter === 'mega' && safeNum(ev.estCrowd, 0) < 10000) return false;
        if (['north', 'central', 'south'].includes(this.eventFilter) && ev.region !== this.eventFilter) return false;
        if (this.eventFilter === 'intl' && !ev.isInternational) return false;
        if (q) {
          const hay = `${ev.title || ''} ${ev.venueName || ''} ${ev.city || ''} ${ev.primaryStation || ''} ${ev.dateStr || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      if (this.eventSort === 'crowd') {
        return [...filtered].sort((a, b) => safeNum(b.estCrowd, 0) - safeNum(a.estCrowd, 0) || safeNum(a.startMs, 0) - safeNum(b.startMs, 0));
      }
      return filtered;
    },

    _renderEventsViewHtml() {
      const evData = this.data.events || {};
      const venues = Array.isArray(evData.venues) ? evData.venues : [];
      const news = Array.isArray(evData.venueNews) ? evData.venueNews : [];
      const filtered = this._getFilteredEvents();

      const filters = [
        { id: 'all', label: `全部場次 (${evData.totalUpcoming || 0})` },
        { id: 'active', label: '🔴 今日／明日＆進散場中' },
        { id: 'mega', label: `🏟️ 萬人巨蛋級 (${evData.megaUpcomingCount || 0})` },
        { id: 'north', label: '北部（大／小巨蛋／青埔）' },
        { id: 'central', label: '中部（台中）' },
        { id: 'south', label: '南部（高雄世運／衛武營）' },
        { id: 'intl', label: '🌍 國際演出／天團場' }
      ];

      return `
        <section class="sp-panel">
          <div class="sp-panel-head">
            <div>
              <h3 class="sp-panel-title">🏟️ 全台 12 大指標爆量場館實戰疏運矩陣（大巨蛋 × 高雄世運 × 小巨蛋 × 青埔 A19）</h3>
              <div class="sp-panel-sub">點擊任一場館卡片立即檢視瓶頸捷運／機捷站、塞車路段、在地繞道秘訣與排程活動（可再點單場深入看攻略）</div>
            </div>
          </div>

          <div class="sp-card-grid">
            ${venues.map((v) => `
              <article class="sp-item-card ${v.surgeNow ? 'is-surge-now' : v.surgeTier === 'extreme' ? 'is-extreme' : v.surgeTier === 'high' ? 'is-high' : ''}">
                <div class="sp-card-top">
                  <div>
                    <div class="sp-card-title sp-focusable" tabindex="0" role="button" data-sp-action="open-venue" data-id="${escapeHtml(v.id)}">${escapeHtml(v.name)}</div>
                    <div class="sp-card-sub">${escapeHtml(v.city || '')} ‧ 主廳／滿場容量 ${fmtNum(v.capacity)} 人</div>
                  </div>
                  <span class="sp-badge ${v.surgeNow ? 'is-rose' : v.surgeTier === 'extreme' ? 'is-amber' : 'is-cyan'}">
                    ${v.surgeNow ? '🔴 進散場進行中' : escapeHtml(v.surgeLabel || '')}
                  </span>
                </div>
                <div class="sp-card-sub">🚇 瓶頸站：<strong>${escapeHtml(v.primaryStation || '')}</strong></div>
                ${v.nextEvent ? `
                  <div class="sp-tip-box ${v.surgeNow ? 'is-warn' : ''}">
                    <strong>近期場次</strong>：${escapeHtml(String(v.nextEvent.dateStr || '').slice(5))} ${escapeHtml(String(v.nextEvent.title || '').slice(0, 36))}<br>
                    ${escapeHtml(v.nextEvent.phaseLabel || '')} ‧ 散場 ${escapeHtml(v.nextEvent.dispersalWindow || '')}
                  </div>
                ` : `<div class="sp-tip-box">${escapeHtml(String(v.bypassTip || '').slice(0, 74))}…</div>`}
                <div class="sp-card-actions">
                  <button type="button" class="sp-btn sp-btn-sm sp-btn-primary sp-focusable" data-sp-action="open-venue" data-id="${escapeHtml(v.id)}">🔎 疏運與繞道攻略</button>
                  <button type="button" class="sp-btn sp-btn-sm sp-focusable" data-sp-action="open-cam" data-keywords="${escapeHtml((v.camKeywords || []).join(','))}" data-lat="${safeNum(v.lat, 25.04)}" data-lon="${safeNum(v.lon, 121.56)}">📹 周邊鏡頭</button>
                </div>
              </article>
            `).join('')}
          </div>
        </section>

        <section class="sp-panel">
          <div class="sp-panel-head">
            <div>
              <h3 class="sp-panel-title">🎤 即時演唱會＆大型展演散場爆量時刻表</h3>
              <div class="sp-panel-sub">整合臺北小巨蛋官方檔期＋文化部全國展演官方 Open Data，自動估算進場與散場尖峰時段</div>
            </div>
          </div>

          <div class="sp-toolbar">
            <div class="sp-pill-strip">
              ${filters.map((f) => `
                <button type="button" class="sp-pill sp-focusable ${this.eventFilter === f.id ? 'active' : ''}" data-sp-action="event-filter" data-val="${f.id}">${escapeHtml(f.label)}</button>
              `).join('')}
            </div>
            <select id="spEventSortSelect" class="sp-sort-select sp-focusable" aria-label="演出排序方式">
              <option value="soonest" ${this.eventSort === 'soonest' ? 'selected' : ''}>排序：最近進散場優先</option>
              <option value="crowd" ${this.eventSort === 'crowd' ? 'selected' : ''}>排序：萬人規模優先</option>
            </select>
            <div class="sp-search-wrap">
              <span class="sp-search-icon" aria-hidden="true">🔍</span>
              <input id="spEventSearchInput" type="search" class="sp-search-input" value="${escapeHtml(this.eventQuery)}" placeholder="搜尋藝人／場館／縣市（如 小巨蛋、田馥甄、衛武營）" aria-label="搜尋演唱會與大型場館活動" />
              <button type="button" class="sp-search-clear sp-focusable" data-sp-action="clear-event-search" aria-label="清除搜尋" ${this.eventQuery ? '' : 'hidden'}>×</button>
            </div>
          </div>

          <div id="spEventListWrap">
            ${this._renderEventCardsHtml(filtered)}
          </div>
        </section>

        ${news.length ? `
          <section class="sp-panel">
            <div class="sp-panel-head">
              <div>
                <h3 class="sp-panel-title">🔥 臺北大巨蛋 × 高雄世運 × 桃園青埔 A19 × 林口體育館 焦點開唱與賽事快訊</h3>
                <div class="sp-panel-sub">搶先追蹤 1.5 萬～5.5 萬人超大型演唱會、棒球場賽事與國際天團來台檔期（自動聚類去重並剔除過期回顧）</div>
              </div>
            </div>
            <div class="sp-news-list">
              ${news.map((n) => {
                const href = safeExternalUrl(n.url);
                return href ? `
                  <a class="sp-news-item sp-focusable" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">
                    <div class="sp-news-title">${n.isInternational ? '🌍 ' : '🏟️ '}${escapeHtml(n.title)}</div>
                    <div class="sp-news-meta">
                      <span class="sp-badge is-violet" style="padding:1px 7px;">${escapeHtml(n.venueName || '')}</span>
                      <span>${escapeHtml(n.source || '')}</span>
                      <span>‧ ${escapeHtml(fmtTaiwanDate(n.publishedAt))}</span>
                    </div>
                  </a>
                ` : '';
              }).join('')}
            </div>
          </section>
        ` : ''}
      `;
    },

    _renderEventCardsHtml(list) {
      if (!list.length) {
        return `<div class="sp-empty-box">目前篩選條件下無排程場次，您可切換為「全部場次」或查看下方大巨蛋／高雄世運／青埔最新快訊。</div>`;
      }
      const nowMs = Date.now();
      return `
        <div class="sp-card-grid is-two">
          ${list.map((ev) => {
            const extUrl = safeExternalUrl(ev.url);
            const prog = computeEventDispersalProgress(ev, nowMs);
            return `
              <article class="sp-item-card ${ev.surgeNow ? 'is-surge-now' : safeNum(ev.estCrowd, 0) >= 10000 ? 'is-high' : ''}">
                <div class="sp-card-top">
                  <div>
                    <div class="sp-card-title sp-focusable" tabindex="0" role="button" data-sp-action="open-event" data-id="${escapeHtml(ev.id)}">
                      ${escapeHtml(ev.title)}
                    </div>
                    <div class="sp-card-sub">📍 ${escapeHtml(ev.venueName || '')}（${escapeHtml(ev.city || '')}）‧ ${escapeHtml(ev.sourceLabel || '')}</div>
                  </div>
                  <span class="sp-badge ${ev.phase === 'dispersing' ? 'is-rose' : ev.surgeNow ? 'is-amber' : ev.phase === 'tomorrow' || ev.phase === 'today' ? 'is-cyan' : ''}">
                    ${escapeHtml(ev.phaseLabel || '')}
                  </span>
                </div>

                <div class="sp-badge-row">
                  <span class="sp-badge ${safeNum(ev.estCrowd, 0) >= 10000 ? 'is-rose' : 'is-violet'}">👥 預估 ${fmtNum(ev.estCrowd)} 人</span>
                  <span class="sp-badge is-cyan">${escapeHtml(ev.categoryLabel || '')}</span>
                  <span class="sp-badge">📅 ${escapeHtml(ev.dateStr || '')} ${escapeHtml(ev.startTime || '')} 開演</span>
                  <span class="sp-badge is-amber">🚨 散場尖峰 ${escapeHtml(ev.dispersalWindow || '')}</span>
                </div>

                <div class="sp-dispersal-meter is-${escapeHtml(prog.tone)}">
                  <div class="sp-dispersal-head">
                    <span class="sp-dispersal-label">${escapeHtml(prog.label)}</span>
                    <span class="sp-dispersal-tag">${escapeHtml(prog.statusTag)}</span>
                  </div>
                  <div class="sp-dispersal-bar" role="progressbar" aria-valuenow="${prog.pct}" aria-valuemin="0" aria-valuemax="100" aria-label="散場人潮階段進度">
                    <span class="sp-dispersal-fill" style="width:${prog.pct}%;"></span>
                  </div>
                </div>

                <div class="sp-bypass-decision-card ${ev.surgeNow || safeNum(ev.estCrowd, 0) >= 10000 ? 'is-urgent' : ''}">
                  <div class="sp-bypass-col is-bottleneck">
                    <span class="sp-bypass-k">🚧 壅塞瓶頸站</span>
                    <span class="sp-bypass-v">${escapeHtml(ev.primaryStation || '周邊主要車站')}</span>
                  </div>
                  <div class="sp-bypass-col is-alt">
                    <span class="sp-bypass-k">✅ 避雷轉乘決策</span>
                    <span class="sp-bypass-v">${escapeHtml(ev.bypassTip || '建議步行至鄰近一站或改搭替代捷運／公車路線')}</span>
                  </div>
                </div>

                <div class="sp-card-actions">
                  <button type="button" class="sp-btn sp-btn-sm sp-btn-primary sp-focusable" data-sp-action="open-event" data-id="${escapeHtml(ev.id)}">🔎 散場疏運全攻略</button>
                  <button type="button" class="sp-btn sp-btn-sm sp-focusable" data-sp-action="export-event-ics" data-id="${escapeHtml(ev.id)}" title="匯出標準 .ics 行事曆提醒（含開演與散場避塞攻略）">📅 加入行事曆</button>
                  <button type="button" class="sp-btn sp-btn-sm sp-focusable" data-sp-action="open-cam" data-keywords="${escapeHtml((ev.camKeywords || []).join(','))}" data-lat="${safeNum(ev.lat, 25.04)}" data-lon="${safeNum(ev.lon, 121.56)}">📹 周邊即時鏡頭</button>
                  ${extUrl ? `<a class="sp-btn sp-btn-sm sp-focusable" href="${escapeHtml(extUrl)}" target="_blank" rel="noopener noreferrer">🔗 官方原頁 ↗</a>` : ''}
                </div>
              </article>
            `;
          }).join('')}
        </div>
      `;
    },

    // ------------------------------------------------------------------------
    // Leaflet 台灣即時戰術雷達地圖（防捲動黑洞 + Zoom 分層簡化 + 單調 Token）
    // ------------------------------------------------------------------------
    async _initOrRefreshMap() {
      const el = document.getElementById('spRadarMap');
      if (!el) return;
      const myToken = ++this._mapInitToken;
      try {
        const L = typeof window.ensureLeafletLoaded === 'function'
          ? await window.ensureLeafletLoaded()
          : window.L;
        if (!L || myToken !== this._mapInitToken || !this.mounted || this.subView !== 'overview') return;
        const freshEl = document.getElementById('spRadarMap');
        if (!freshEl) return;
        if (this._map) this._destroyMap();

        const isTouchCoarse = Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
        const startCenter = this._pendingMapFocus
          ? [this._pendingMapFocus.lat, this._pendingMapFocus.lon]
          : (this._savedMapView ? [this._savedMapView.lat, this._savedMapView.lon] : [23.85, 121.05]);
        const startZoom = this._pendingMapFocus
          ? this._pendingMapFocus.zoom
          : (this._savedMapView ? this._savedMapView.zoom : 7);
        this._pendingMapFocus = null;

        const map = L.map(freshEl, {
          center: startCenter,
          zoom: startZoom,
          minZoom: 6,
          maxZoom: 16,
          zoomControl: true,
          attributionControl: true,
          scrollWheelZoom: false,
          touchZoom: !isTouchCoarse || this.mapDragUnlocked,
          dragging: !isTouchCoarse || this.mapDragUnlocked
        });
        this._map = map;
        freshEl.classList.toggle('is-touch-locked', Boolean(isTouchCoarse && !this.mapDragUnlocked));

        // 桌機點擊地圖才啟用滾輪縮放，移開即鎖定防止攔截整頁捲動
        if (!isTouchCoarse) {
          map.on('focus click', () => { try { map.scrollWheelZoom.enable(); } catch (_) {} });
          map.on('mouseout', () => { try { map.scrollWheelZoom.disable(); } catch (_) {} });
        }

        // 依縮放層級動態精簡標籤避免低 Zoom 重疊
        const syncZoomClass = () => {
          if (!freshEl) return;
          const z = map.getZoom();
          freshEl.classList.toggle('sp-zoom-low', z <= 8);
          freshEl.classList.toggle('sp-zoom-mid', z >= 9 && z <= 10);
          freshEl.classList.toggle('sp-zoom-high', z >= 11);
        };
        map.on('zoomend', syncZoomClass);
        syncZoomClass();

        // 免金鑰 OpenStreetMap 標準圖磚（深淺主題完全由 CSS filter 即時切換，無重複重載）
        this._tileLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
          maxZoom: 18,
          attribution: '&copy; OpenStreetMap contributors'
        }).addTo(map);

        this._planeLayer = L.layerGroup().addTo(map);
        this._portLayer = L.layerGroup().addTo(map);
        this._venueLayer = L.layerGroup().addTo(map);
        this._updateMapMarkers();

        if (this._invalidateTimer) clearTimeout(this._invalidateTimer);
        this._invalidateTimer = setTimeout(() => {
          if (this._map === map && this.mounted) {
            try { map.invalidateSize(true); } catch (_) {}
          }
        }, 200);
      } catch (err) {
        console.warn('[SkyPulse] Leaflet 地圖載入失敗:', err);
        const failEl = document.getElementById('spRadarMap');
        if (failEl && this.mounted) {
          failEl.innerHTML = '<div class="sp-empty-box" style="margin:24px;">📡 目前處於離線狀態或圖磚服務暫不可用，您仍可切換上方「台灣天空飛機／國際郵輪／演唱會散場」子分頁檢視完整即時清單。</div>';
        }
      }
    },

    _updateMapMarkers() {
      if (!this._map || !this.data || typeof window.L === 'undefined') return;
      this._planeLayer.clearLayers();
      this._portLayer.clearLayers();
      this._venueLayer.clearLayers();

      const showSky = this.mapLayerFilter === 'all' || this.mapLayerFilter === 'sky';
      const showCruise = this.mapLayerFilter === 'all' || this.mapLayerFilter === 'cruise';
      const showEvents = this.mapLayerFilter === 'all' || this.mapLayerFilter === 'events';

      if (showSky) {
        const planes = Array.isArray(this.data.sky?.aircraft) ? this.data.sky.aircraft : [];
        for (const a of planes) {
          if (!Number.isFinite(Number(a.lat)) || !Number.isFinite(Number(a.lon))) continue;
          const icon = window.L.divIcon({
            className: 'sp-plane-marker',
            html: buildPlaneSvgHtml(a),
            iconSize: [28, 28],
            iconAnchor: [14, 14]
          });
          const zOff = (a.phase === 'approach' || a.isNearQingpu) ? 400 : (a.phase === 'climb' || a.phase === 'low') ? 260 : 0;
          const mk = window.L.marker([Number(a.lat), Number(a.lon)], { icon, zIndexOffset: zOff }).addTo(this._planeLayer);
          mk.on('click', () => this.openPlaneDetail(a.hex));
        }
      }

      if (showCruise) {
        const ports = Array.isArray(this.data.cruise?.ports) ? this.data.cruise.ports : [];
        for (const p of ports) {
          if (!Number.isFinite(Number(p.lat)) || !Number.isFinite(Number(p.lon))) continue;
          const hasShip = safeNum(p.upcomingCount, 0) > 0;
          const icon = window.L.divIcon({
            className: 'sp-plane-marker',
            html: `<div class="sp-pin-anchor"><div class="sp-port-pin ${hasShip ? 'has-ship' : ''}"><span>⚓</span><span class="sp-pin-txt">${escapeHtml(p.name)}${hasShip ? ` (${fmtNum(safeNum(p.upcomingCount, 0))})` : ''}</span></div></div>`,
            iconSize: null
          });
          const mk = window.L.marker([Number(p.lat), Number(p.lon)], { icon, zIndexOffset: hasShip ? 520 : 180 }).addTo(this._portLayer);
          mk.on('click', () => this.openPortDetail(p.id));
        }
      }

      if (showEvents) {
        const venues = Array.isArray(this.data.events?.venues) ? this.data.events.venues : [];
        for (const v of venues) {
          if (!Number.isFinite(Number(v.lat)) || !Number.isFinite(Number(v.lon))) continue;
          const shortTitle = VENUE_SHORT_LABELS[v.id] || String(v.name || '').replace(/（.*）/, '').slice(0, 7);
          const icon = window.L.divIcon({
            className: 'sp-plane-marker',
            html: `<div class="sp-pin-anchor"><div class="sp-venue-pin ${v.surgeNow ? 'is-surge' : ''}"><span>🎤</span><span class="sp-pin-txt">${escapeHtml(shortTitle)}${v.surgeNow ? ' 🔥' : ''}</span></div></div>`,
            iconSize: null
          });
          const mk = window.L.marker([Number(v.lat), Number(v.lon)], { icon, zIndexOffset: v.surgeNow ? 640 : 220 }).addTo(this._venueLayer);
          mk.on('click', () => this.openVenueDetail(v.id));
        }
      }
    },

    _destroyMap() {
      if (this._invalidateTimer) { clearTimeout(this._invalidateTimer); this._invalidateTimer = null; }
      if (this._map) {
        try { this._map.remove(); } catch (_) {}
        this._map = null;
        this._tileLayer = null;
        this._planeLayer = null;
        this._portLayer = null;
        this._venueLayer = null;
      }
    },

    // ------------------------------------------------------------------------
    // 全物件多層鑽取詳情彈窗 (#spDetailModal) ＋ 焦點還原 ＋ ARIA
    // ------------------------------------------------------------------------
    _ensureModalDom() {
      if (document.getElementById('spDetailModal')) return;
      const div = document.createElement('div');
      div.id = 'spDetailModal';
      div.className = 'sp-modal-overlay';
      div.setAttribute('role', 'dialog');
      div.setAttribute('aria-modal', 'true');
      div.setAttribute('aria-hidden', 'true');
      div.setAttribute('aria-labelledby', 'spDetailTitle');
      div.innerHTML = `
        <div class="sp-modal-dialog">
          <div class="sp-modal-header">
            <div style="min-width:0;flex:1;">
              <div id="spDetailTitle" class="sp-modal-title">詳情</div>
              <div id="spDetailSub" class="sp-modal-sub"></div>
            </div>
            <button type="button" class="sp-modal-close sp-focusable" data-sp-action="close-modal" aria-label="關閉詳情">×</button>
          </div>
          <div id="spDetailBody" class="sp-modal-body"></div>
        </div>
      `;
      div.addEventListener('click', (e) => {
        if (e.target === div) { this.closeDetailModal(); return; }
        const actBtn = e.target.closest('[data-sp-action]');
        if (actBtn) this._handleAction(actBtn, e);
      });
      div.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          const actBtn = e.target.closest('[data-sp-action][role="button"]');
          if (actBtn) {
            e.preventDefault();
            this._handleAction(actBtn, e);
          }
        }
      });
      document.body.appendChild(div);
    },

    _openModal(title, sub, bodyHtml, historyEntry = null, pushHistory = false) {
      this._ensureModalDom();
      const overlay = document.getElementById('spDetailModal');
      const tEl = document.getElementById('spDetailTitle');
      const sEl = document.getElementById('spDetailSub');
      const bEl = document.getElementById('spDetailBody');
      if (!overlay || !tEl || !bEl) return;

      const wasOpen = overlay.classList.contains('active');
      if (!wasOpen) {
        this._lastFocusEl = document.activeElement;
        this._modalHistory = [];
      } else if (pushHistory && this._currentModalEntry) {
        this._modalHistory.push(this._currentModalEntry);
        if (this._modalHistory.length > 8) this._modalHistory.shift();
      }
      this._currentModalEntry = historyEntry;

      const hasBack = this._modalHistory.length > 0;
      const topNavHtml = hasBack ? `
        <div class="sp-modal-nav-bar">
          <button type="button" class="sp-btn sp-btn-sm sp-focusable" data-sp-action="modal-back">← 返回上一層（${this._modalHistory.length}）</button>
          <span style="font-size:0.73rem;color:var(--text-muted);">跨層探索模式</span>
        </div>
      ` : '';

      tEl.textContent = title;
      if (sEl) sEl.textContent = sub || '';
      bEl.innerHTML = `${topNavHtml}${bodyHtml}
        <div class="sp-modal-bottom-bar">
          ${hasBack ? '<button type="button" class="sp-btn sp-focusable" data-sp-action="modal-back">← 返回上一層</button>' : ''}
          <button type="button" class="sp-btn sp-btn-primary sp-focusable" data-sp-action="close-modal">✕ 關閉詳情</button>
        </div>
      `;
      bEl.scrollTop = 0;
      overlay.classList.add('active');
      overlay.setAttribute('aria-hidden', 'false');
      document.body.classList.add('sp-modal-open');

      const closeBtn = overlay.querySelector('.sp-modal-close');
      if (closeBtn) { try { closeBtn.focus(); } catch (_) {} }
    },

    _popModalHistory() {
      this._currentModalEntry = null;
      while (this._modalHistory.length > 0) {
        const prev = this._modalHistory.pop();
        if (!prev) continue;
        let opened = false;
        if (prev.kind === 'plane') opened = this.openPlaneDetail(prev.id, false);
        else if (prev.kind === 'cruise') opened = this.openCruiseDetail(prev.id, false);
        else if (prev.kind === 'port') opened = this.openPortDetail(prev.id, false);
        else if (prev.kind === 'event') opened = this.openEventDetail(prev.id, false);
        else if (prev.kind === 'venue') opened = this.openVenueDetail(prev.id, false);
        if (opened) return;
      }
      this.closeDetailModal();
    },

    closeDetailModal(skipRestoreFocus = false) {
      const overlay = document.getElementById('spDetailModal');
      if (overlay) {
        overlay.classList.remove('active');
        overlay.setAttribute('aria-hidden', 'true');
      }
      document.body.classList.remove('sp-modal-open');
      this._modalHistory = [];
      this._currentModalEntry = null;
      if (!skipRestoreFocus && this._lastFocusEl && typeof this._lastFocusEl.focus === 'function' && document.contains(this._lastFocusEl)) {
        try { this._lastFocusEl.focus(); } catch (_) {}
      }
      this._lastFocusEl = null;
    },

    openPlaneDetail(hex, push = true) {
      const a = (this.data?.sky?.aircraft || []).find((x) => x.hex === hex);
      if (!a) return false;
      const rt = a.routeMatched;
      const camKw = this._getAirportCamKeywords(a.nearestAirport);
      const hexUpper = String(a.hex || '').toUpperCase();
      this._openModal(
        `${a.flag || '✈️'} ${a.iataFlightNo || a.callsign} ‧ ${a.airline || ''}`,
        `呼號 ${a.callsign || ''}${a.registration ? ` ‧ 機身註冊 ${a.registration}` : ''} ‧ ICAO24 ${hexUpper}`,
        `
          <div class="sp-badge-row">
            <span class="sp-badge is-cyan">${escapeHtml(a.phaseLabel || '')}</span>
            ${a.aircraftModel ? `<span class="sp-badge is-violet">🛩️ ${escapeHtml(a.aircraftModel)}</span>` : ''}
            ${a.isNearQingpu ? '<span class="sp-badge is-emerald">✨ 正位於桃園青埔觀機圈內</span>' : ''}
            ${a.isOverTaipei ? '<span class="sp-badge is-amber">🏙️ 正飛越台北市區上空</span>' : ''}
          </div>
          <div class="sp-detail-card">
            <div class="sp-detail-head">📡 即時 ADS-B 遙測飛航參數</div>
            <div class="sp-kv-list">
              <div><strong>目前座標</strong>：北緯 ${safeNum(a.lat, 0)}°、東經 ${safeNum(a.lon, 0)}°（距 ${escapeHtml(a.nearestAirportName || '')} 約 <strong>${safeNum(a.distToAirportKm, 0)} km</strong>）</div>
              <div><strong>氣壓高度</strong>：${a.altFt !== null && a.altFt !== undefined ? `${fmtNum(a.altFt)} 英尺（約 ${fmtNum(a.altM)} 公尺）` : '地面／低空'}</div>
              <div><strong>對地航速</strong>：${a.speedKmh !== null && a.speedKmh !== undefined ? `${fmtNum(a.speedKmh)} km/h（${fmtNum(a.speedKt)} 節）` : '—'}</div>
              <div><strong>航向與爬升率</strong>：真航向 ${safeNum(a.track, 0)}° ‧ 垂直速率 ${safeNum(a.vRateFpm, 0) > 0 ? `+${safeNum(a.vRateFpm, 0)}` : safeNum(a.vRateFpm, 0)} ft/min${a.squawk ? ` ‧ 應答機 ${escapeHtml(a.squawk)}` : ''}</div>
            </div>
          </div>
          ${rt ? `
            <div class="sp-detail-card is-emerald">
              <div class="sp-detail-head">🛫 機場班表實時配對資訊</div>
              <div class="sp-kv-list">
                <div><strong>航線方向</strong>：${rt.dir === 'in'
                  ? `${escapeHtml(rt.remoteName || rt.remoteIata)} (${escapeHtml(rt.remoteIata)}) ➔ ${escapeHtml(rt.twAirport)}`
                  : `${escapeHtml(rt.twAirport)} ➔ ${escapeHtml(rt.remoteName || rt.remoteIata)} (${escapeHtml(rt.remoteIata)})`}</div>
                <div><strong>航廈與登機門</strong>：${escapeHtml(rt.terminal || '—')}${rt.gate ? ` ‧ 登機門 ${escapeHtml(rt.gate)}` : ''}</div>
                <div><strong>表定／預估時間</strong>：${escapeHtml(rt.scheduledTime || '—')} ／ ${escapeHtml(rt.estimatedTime || '—')}（${escapeHtml(rt.statusText || '正常')}）</div>
              </div>
            </div>
          ` : ''}
          <div class="sp-card-actions">
            <button type="button" class="sp-btn sp-btn-primary sp-focusable" data-sp-action="map-focus" data-lat="${safeNum(a.lat, 23.85)}" data-lon="${safeNum(a.lon, 121.05)}" data-zoom="11" data-jump-map="1">🗺️ 在雷達地圖追蹤</button>
            <button type="button" class="sp-btn sp-focusable" data-sp-action="open-cam" data-keywords="${escapeHtml(camKw)}" data-lat="${safeNum(a.lat, 23.85)}" data-lon="${safeNum(a.lon, 121.05)}">📹 開啟 ${escapeHtml(a.nearestAirportName || '')} 周邊鏡頭</button>
            <a class="sp-btn sp-focusable" href="https://globe.adsbexchange.com/?icao=${encodeURIComponent(a.hex || '')}" target="_blank" rel="noopener noreferrer">🔗 ADS-B 完整軌跡 ↗</a>
          </div>
        `,
        { kind: 'plane', id: hex },
        push
      );
      return true;
    },

    openCruiseDetail(cruiseId, push = true) {
      const c = (this.data?.cruise?.arrivals || []).find((x) => x.id === cruiseId);
      if (!c) return false;
      const offUrl = safeExternalUrl(c.officialUrl);
      this._openModal(
        `🚢 ${c.shipName || ''}`,
        `${c.cruiseLine || ''} ‧ ${c.portName || ''} ${formatBerthLabel(c.berth)} ‧ ${c.statusLabel || ''}`,
        `
          <div class="sp-badge-row">
            <span class="sp-badge ${c.surgeLevel === 'extreme' ? 'is-rose' : 'is-emerald'}">${escapeHtml(c.surgeLabel || '')}</span>
            <span class="sp-badge is-cyan">${c.isTransitCall ? '🌍 掛靠港（整日岸上觀光團）' : '🏠 台灣母港（上下船車流爆量）'}</span>
            <span class="sp-badge">⚖️ ${fmtNum(c.tonnage)} 噸</span>
          </div>
          <div class="sp-detail-card">
            <div class="sp-detail-head">⚓ 臺灣港務公司官方靠泊時程</div>
            <div class="sp-kv-list">
              <div><strong>到港時間</strong>：${escapeHtml(c.arrivalDisplay || `${c.arrivalDate} ${c.arrivalTime}`)}</div>
              <div><strong>離港時間</strong>：${escapeHtml(c.departureDisplay || `${c.departureDate} ${c.departureTime}`)}</div>
              <div><strong>停靠碼頭</strong>：${escapeHtml(c.portName || '')} <span class="sp-nowrap">${escapeHtml(formatBerthLabel(c.berth))}</span></div>
              <div><strong>航程路線</strong>：${escapeHtml(c.prevPort || '—')} ➔ <strong>${escapeHtml(c.portName || '')}</strong> ➔ ${escapeHtml(c.nextPort || '—')}</div>
              <div><strong>主力客群結構</strong>：${escapeHtml(c.originHint || '')}</div>
            </div>
          </div>
          <div class="sp-detail-card is-warn">
            <div class="sp-detail-head">🚨 登岸外溢人潮與港區疏運預警</div>
            <div class="sp-kv-list">
              <div><strong>人潮研判</strong>：${escapeHtml(c.highlight || '')}</div>
              <div><strong>預計湧入熱點</strong>：${escapeHtml((c.spilloverSpots || []).join(' ‧ '))}</div>
              <div><strong>聯外交通提醒</strong>：${escapeHtml(c.transitNote || '')}</div>
            </div>
          </div>
          <div class="sp-card-actions">
            <button type="button" class="sp-btn sp-btn-primary sp-focusable" data-sp-action="open-cam" data-keywords="${escapeHtml((c.camKeywords || []).join(','))}" data-lat="${safeNum(c.lat, 25.1345)}" data-lon="${safeNum(c.lon, 121.7418)}">📹 開啟${escapeHtml(c.portName)}周邊即時影像</button>
            <button type="button" class="sp-btn sp-focusable" data-sp-action="export-cruise-ics" data-id="${escapeHtml(c.id)}">📅 加入行事曆 (.ics)</button>
            <button type="button" class="sp-btn sp-btn-emerald sp-focusable" data-sp-action="jump-foreign">🌍 切至「國際旅人」看外客動態</button>
            ${offUrl ? `<a class="sp-btn sp-focusable" href="${escapeHtml(offUrl)}" target="_blank" rel="noopener noreferrer">🔗 港務公司官方頁面 ↗</a>` : ''}
          </div>
        `,
        { kind: 'cruise', id: cruiseId },
        push
      );
      return true;
    },

    openPortDetail(portId, push = true) {
      const p = (this.data?.cruise?.ports || []).find((x) => x.id === portId);
      if (!p) return false;
      const ships = (this.data?.cruise?.arrivals || []).filter((c) => c.portId === portId);
      const offUrl = safeExternalUrl(p.officialUrl);
      this._openModal(
        `⚓ ${p.name}（${p.city || ''}）`,
        `${p.enName || ''} ‧ ${p.berths || ''}`,
        `
          <div class="sp-detail-card">
            <div class="sp-detail-head">🚌 港區交通與觀光外溢動線</div>
            <div class="sp-kv-list">
              <div><strong>旅客碼頭</strong>：${escapeHtml(p.berths || '')}</div>
              <div><strong>聯外交通</strong>：${escapeHtml(p.transitNote || '')}</div>
              <div><strong>郵輪客必訪外溢景點</strong>：${escapeHtml((p.spilloverSpots || []).join(' ‧ '))}</div>
            </div>
          </div>
          <div class="sp-detail-card is-emerald">
            <div class="sp-detail-head">🚢 近期官方預報靠泊船次（共 ${ships.length} 航次 ‧ 點擊看郵輪全攻略）</div>
            ${ships.length ? `
              <div class="sp-drill-list">
                ${ships.map((c) => `
                  <button type="button" class="sp-drill-btn sp-focusable" data-sp-action="open-cruise" data-id="${escapeHtml(c.id)}">
                    <strong>🚢 ${escapeHtml(c.shipName)}（${escapeHtml(c.statusLabel)}） →</strong>
                    <span style="color:var(--text-secondary);font-size:0.75rem;">${escapeHtml(c.arrivalDate)} ${escapeHtml(c.arrivalTime)}~${escapeHtml(c.departureTime)} ‧ <span class="sp-nowrap">${escapeHtml(formatBerthLabel(c.berth))}</span> ‧ ${escapeHtml(c.mode)} ‧ 約 ${fmtNum(c.estPassengers)} 人</span>
                  </button>
                `).join('')}
              </div>
            ` : '<div class="sp-card-sub">臺灣港務公司近期暫無排定靠泊航班。</div>'}
          </div>
          <div class="sp-card-actions">
            <button type="button" class="sp-btn sp-btn-primary sp-focusable" data-sp-action="open-cam" data-keywords="${escapeHtml((p.camKeywords || []).join(','))}" data-lat="${safeNum(p.lat, 25.1345)}" data-lon="${safeNum(p.lon, 121.7418)}">📹 開啟${escapeHtml(p.name)}周邊鏡頭</button>
            ${offUrl ? `<a class="sp-btn sp-focusable" href="${escapeHtml(offUrl)}" target="_blank" rel="noopener noreferrer">🔗 臺灣港務公司港區頁 ↗</a>` : ''}
          </div>
        `,
        { kind: 'port', id: portId },
        push
      );
      return true;
    },

    openEventDetail(eventId, push = true) {
      const ev = (this.data?.events?.events || []).find((x) => x.id === eventId);
      if (!ev) return false;
      const extUrl = safeExternalUrl(ev.url);
      this._openModal(
        `🎤 ${ev.title || ''}`,
        `${ev.venueName || ''}（${ev.city || ''}）‧ ${ev.dateStr || ''} ${ev.startTime || ''} 開演`,
        `
          <div class="sp-badge-row">
            <span class="sp-badge ${ev.phase === 'dispersing' ? 'is-rose' : ev.surgeNow ? 'is-amber' : 'is-cyan'}">${escapeHtml(ev.phaseLabel || '')}</span>
            <span class="sp-badge is-rose">👥 預估人潮 ${fmtNum(ev.estCrowd)} 人</span>
            <span class="sp-badge is-amber">🚨 散場爆量窗 ${escapeHtml(ev.dispersalWindow || '')}</span>
          </div>
          <div class="sp-detail-card is-warn">
            <div class="sp-detail-head">🚇 散場軌道瓶頸與塞車路段預警</div>
            <div class="sp-kv-list">
              <div><strong>主要瓶頸車站</strong>：${escapeHtml(ev.primaryStation || '')}</div>
              <div><strong>受影響大眾運輸</strong>：${escapeHtml((ev.affectedLines || []).join(' ‧ '))}</div>
              <div><strong>周邊易壅塞路段</strong>：${escapeHtml(ev.congestedRoads || '')}</div>
            </div>
          </div>
          <div class="sp-detail-card is-emerald">
            <div class="sp-detail-head">💡 在地內行避塞繞道秘訣</div>
            <div class="sp-kv-list"><div>${escapeHtml(ev.bypassTip || '')}</div></div>
          </div>
          <div class="sp-card-actions">
            <button type="button" class="sp-btn sp-btn-primary sp-focusable" data-sp-action="map-focus" data-lat="${safeNum(ev.lat, 25.04)}" data-lon="${safeNum(ev.lon, 121.56)}" data-zoom="13" data-jump-map="1">🗺️ 在雷達地圖檢視</button>
            <button type="button" class="sp-btn sp-focusable" data-sp-action="export-event-ics" data-id="${escapeHtml(ev.id)}">📅 加入行事曆 (.ics)</button>
            <button type="button" class="sp-btn sp-focusable" data-sp-action="open-cam" data-keywords="${escapeHtml((ev.camKeywords || []).join(','))}" data-lat="${safeNum(ev.lat, 25.04)}" data-lon="${safeNum(ev.lon, 121.56)}">📹 開啟場館周邊鏡頭</button>
            ${extUrl ? `<a class="sp-btn sp-focusable" href="${escapeHtml(extUrl)}" target="_blank" rel="noopener noreferrer">🔗 前往官方節目頁面 ↗</a>` : ''}
          </div>
        `,
        { kind: 'event', id: eventId },
        push
      );
      return true;
    },

    openVenueDetail(venueId, push = true) {
      const v = (this.data?.events?.venues || []).find((x) => x.id === venueId);
      if (!v) return false;
      const vEvents = (this.data?.events?.events || []).filter((e) => e.venueId === venueId).slice(0, 8);
      const vNews = (this.data?.events?.venueNews || []).filter((n) => n.venueId === venueId).slice(0, 5);
      const offUrl = safeExternalUrl(v.officialUrl);
      this._openModal(
        `🏟️ ${v.name}`,
        `${v.enName || ''} ‧ ${v.city || ''} ‧ 滿場容量 ${fmtNum(v.capacity)} 人`,
        `
          <div class="sp-badge-row">
            <span class="sp-badge ${v.surgeNow ? 'is-rose' : 'is-amber'}">${v.surgeNow ? '🔴 目前有進散場人潮' : escapeHtml(v.surgeLabel || '')}</span>
            <span class="sp-badge is-cyan">🚇 ${escapeHtml(v.primaryStation || '')}</span>
          </div>
          <div class="sp-detail-card is-warn">
            <div class="sp-detail-head">🚧 散場塞車與軌道爆量分析</div>
            <div class="sp-kv-list">
              <div><strong>影響路線</strong>：${escapeHtml((v.affectedLines || []).join(' ‧ '))}</div>
              <div><strong>易塞道路</strong>：${escapeHtml(v.congestedRoads || '')}</div>
              <div><strong>在地避塞繞道</strong>：${escapeHtml(v.bypassTip || '')}</div>
            </div>
          </div>
          <div class="sp-detail-card is-emerald">
            <div class="sp-detail-head">📅 已排定近期場次（${vEvents.length} 場 ‧ 點擊看該場散場倒數與攻略）</div>
            ${vEvents.length ? `
              <div class="sp-drill-list">
                ${vEvents.map((e) => `
                  <button type="button" class="sp-drill-btn sp-focusable" data-sp-action="open-event" data-id="${escapeHtml(e.id)}">
                    <strong>🎤 ${escapeHtml(e.dateStr)} ${escapeHtml(e.startTime)} — ${escapeHtml(e.title)} →</strong>
                    <span style="color:var(--text-secondary);font-size:0.75rem;">${escapeHtml(e.phaseLabel)} ‧ 預估 ${fmtNum(e.estCrowd)} 人 ‧ 散場 ${escapeHtml(e.dispersalWindow)}</span>
                  </button>
                `).join('')}
              </div>
            ` : '<div class="sp-card-sub">目前官方藝文檔期清單暫無近 45 日排程，請參考下方最新媒體開唱快訊。</div>'}
          </div>
          ${vNews.length ? `
            <div class="sp-detail-card">
              <div class="sp-detail-head">📰 該場館最新演唱會與賽事快訊</div>
              <div class="sp-kv-list">
                ${vNews.map((n) => {
                  const href = safeExternalUrl(n.url);
                  return href ? `<div>• <a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" style="color:var(--sp-sky);text-decoration:none;">${escapeHtml(n.title)} ↗</a></div>` : '';
                }).join('')}
              </div>
            </div>
          ` : ''}
          <div class="sp-card-actions">
            <button type="button" class="sp-btn sp-btn-primary sp-focusable" data-sp-action="open-cam" data-keywords="${escapeHtml((v.camKeywords || []).join(','))}" data-lat="${safeNum(v.lat, 25.04)}" data-lon="${safeNum(v.lon, 121.56)}">📹 開啟周邊即時鏡頭</button>
            ${offUrl ? `<a class="sp-btn sp-focusable" href="${escapeHtml(offUrl)}" target="_blank" rel="noopener noreferrer">🔗 場館官方網站 ↗</a>` : ''}
          </div>
        `,
        { kind: 'venue', id: venueId },
        push
      );
      return true;
    },

    // ------------------------------------------------------------------------
    // 與主站即時監視器（openModalView）、地圖聚焦、國際旅人跨模組聯動
    // ------------------------------------------------------------------------
    // 嚴格鎖定台灣攝影機池＋真實欄位（name/areaTag/district/tag/authority）＋地理距離排序，徹底杜絕舊金山金門大橋與台北基隆河誤配
    _openNearbyCameraByKeywords(keywordsCsv, targetLat = null, targetLon = null) {
      const kws = String(keywordsCsv || '').split(',').map((s) => s.trim()).filter(Boolean);
      const app = window.monitorApp;
      if (!app) return;

      const twCenterRe = /^(dual|qingpu|banqiao|tourist|tw_)/;
      const isTwCoord = (lat, lon) => {
        const la = safeNum(lat, NaN);
        const lo = safeNum(lon, NaN);
        return Number.isFinite(la) && Number.isFinite(lo) && la >= 21.5 && la <= 26.6 && lo >= 118.0 && lo <= 122.5;
      };

      const twCamMap = new Map();
      try {
        const camDict = window.CAMERAS_DATA && window.CAMERAS_DATA.cameras;
        if (camDict && typeof camDict === 'object') {
          Object.entries(camDict).forEach(([cid, arr]) => {
            if (!twCenterRe.test(cid) || !Array.isArray(arr)) return;
            arr.forEach((c) => {
              if (c && c.id && !twCamMap.has(c.id)) twCamMap.set(c.id, c);
            });
          });
        }
        if (twCamMap.size === 0 && typeof app.getAllUniqueCameras === 'function') {
          app.getAllUniqueCameras().forEach((c) => {
            if (c && c.id && (String(c.id).startsWith('tw-') || isTwCoord(c.lat, c.lon))) {
              if (!twCamMap.has(c.id)) twCamMap.set(c.id, c);
            }
          });
        }
      } catch (_) {}

      const twCams = Array.from(twCamMap.values());
      const hasTargetCoord = Number.isFinite(targetLat) && Number.isFinite(targetLon);

      let matched = null;
      let bestScore = -Infinity;
      for (const c of twCams) {
        const hay = `${c.name || ''} ${c.areaTag || ''} ${c.district || ''} ${c.tag || ''} ${c.authority || ''}`;
        let kwScore = 0;
        for (let i = 0; i < kws.length; i += 1) {
          const kw = kws[i];
          if (!hay.includes(kw)) continue;
          // 排除「基隆港」關鍵字「基隆」誤命中台北「基隆河」水岸鏡頭
          if (kw === '基隆' && hay.includes('基隆河') && !/基隆港|基隆市|廟口|正濱|和平島|潮境|八斗子/.test(hay)) continue;
          kwScore = Math.max(kwScore, (kws.length - i) * 100);
        }
        const camLat = safeNum(c.lat, NaN);
        const camLon = safeNum(c.lon, NaN);
        const distKm = (hasTargetCoord && Number.isFinite(camLat) && Number.isFinite(camLon))
          ? haversineKmClient(targetLat, targetLon, camLat, camLon)
          : null;

        if (kwScore <= 0) {
          // 無關鍵字命中時，僅容許 35 km 內最近台灣鏡頭作為地理備援
          if (distKm !== null && distKm <= 35) {
            const proxScore = 40 - distKm;
            if (proxScore > bestScore) { bestScore = proxScore; matched = c; }
          }
          continue;
        }
        // 關鍵字分數加上地理近距加權（遠於 60 km 扣分避免跨縣市誤配）
        const distBonus = distKm === null ? 0 : (distKm <= 15 ? 90 - distKm * 3 : distKm <= 60 ? 40 - distKm * 0.6 : -80);
        const totalScore = kwScore + distBonus;
        if (totalScore > bestScore) {
          bestScore = totalScore;
          matched = c;
        }
      }

      // 先還原詳情彈窗焦點，再以 preserveTrigger=false 開啟主站鏡頭彈窗，確保關閉後鍵盤／TV D-Pad 焦點不斷鏈
      this.closeDetailModal(false);

      if (matched && matched.id && typeof app.openModalView === 'function') {
        app.openModalView(matched.id, false);
        return;
      }

      const targetCenter = kws.some((k) => /桃園|青埔|機場/.test(k)) ? 'qingpu'
        : kws.some((k) => /高雄|小港|左營|愛河|鳳山/.test(k)) ? 'tw_kaohsiung'
          : kws.some((k) => /台中|高美/.test(k)) ? 'tw_taichung'
            : kws.some((k) => /基隆|九份/.test(k)) ? 'tw_newtaipei'
              : kws.some((k) => /花蓮/.test(k)) ? 'tw_hualien'
                : kws.some((k) => /台東/.test(k)) ? 'tw_taitung'
                  : kws.some((k) => /台南|安平/.test(k)) ? 'tw_tainan'
                    : kws.some((k) => /澎湖|馬公|金門|馬祖/.test(k)) ? 'tw_islands'
                      : kws.some((k) => /宜蘭|蘇澳/.test(k)) ? 'tw_yilan'
                        : 'tw_taipei';
      if (typeof app.exitSkyPulseView === 'function') app.exitSkyPulseView();
      if (typeof app.switchCenter === 'function') app.switchCenter(targetCenter);
    },

    focusLowestApproachingAircraft() {
      const list = Array.isArray(this.data?.sky?.aircraft) ? this.data.sky.aircraft : [];
      const airborne = list.filter((a) => a && a.phase !== 'ground' && Number.isFinite(Number(a.altFt)) && Number(a.altFt) > 0 && Number.isFinite(Number(a.lat)) && Number.isFinite(Number(a.lon)));
      if (!airborne.length) {
        if (typeof window.showToast === 'function') {
          window.showToast('目前台灣空域暫無有效低空飛行中航機訊號', 'info');
        }
        return null;
      }
      const approaching = airborne.filter((a) => a.phase === 'approach' || a.phase === 'low');
      const pool = approaching.length > 0 ? approaching : airborne;
      pool.sort((a, b) => safeNum(a.altFt, 999999) - safeNum(b.altFt, 999999) || safeNum(a.distToAirportKm, 999) - safeNum(b.distToAirportKm, 999));
      const target = pool[0];
      if (!target) return null;

      if (this.subView === 'overview' && this._map) {
        if (this.mapLayerFilter !== 'all' && this.mapLayerFilter !== 'sky') {
          this.mapLayerFilter = 'all';
          document.querySelectorAll('[data-sp-action="map-layer"]').forEach((b) => {
            b.classList.toggle('active', b.getAttribute('data-val') === 'all');
          });
          this._updateMapMarkers();
        }
        try { this._map.flyTo([Number(target.lat), Number(target.lon)], 12, { duration: 0.75 }); } catch (_) {}
      }
      this.openPlaneDetail(target.hex, false);
      const flightLabel = target.iataFlightNo || target.callsign || target.hex;
      const distHint = target.nearestAirportName && Number.isFinite(Number(target.distToAirportKm))
        ? ` ‧ 距${target.nearestAirportName} ${Number(target.distToAirportKm).toFixed(1)} km`
        : '';
      if (typeof window.showToast === 'function') {
        window.showToast(`🎯 已鎖定最低空班機：${flightLabel}（${fmtNum(target.altFt)} ft${distHint}）`, 'success');
      }
      return target;
    },

    _handleAction(el) {
      const act = el.getAttribute('data-sp-action');
      if (!act) return;
      if (act === 'close-modal') { this.closeDetailModal(); return; }
      if (act === 'modal-back') { this._popModalHistory(); return; }
      if (act === 'refresh') {
        if (this.loading) return;
        this.loadData(true);
        return;
      }
      if (act === 'focus-lowest-approach') {
        this.focusLowestApproachingAircraft();
        return;
      }
      if (act === 'sky-airline-filter') {
        const airline = String(el.getAttribute('data-airline') || '').trim();
        this.skyQuery = this.skyQuery.trim().toLowerCase() === airline.toLowerCase() ? '' : airline;
        const inp = document.getElementById('spSkySearchInput');
        if (inp) inp.value = this.skyQuery;
        const clr = document.querySelector('[data-sp-action="clear-sky-search"]');
        if (clr) clr.hidden = !this.skyQuery;
        document.querySelectorAll('[data-sp-action="sky-airline-filter"]').forEach((b) => {
          const nm = String(b.getAttribute('data-airline') || '').trim().toLowerCase();
          b.classList.toggle('is-active', Boolean(this.skyQuery) && nm === this.skyQuery.trim().toLowerCase());
        });
        const listEl = document.getElementById('spSkyListWrap');
        if (listEl) listEl.innerHTML = this._renderSkyCardsHtml();
        return;
      }
      if (act === 'export-cruise-ics') {
        const cid = el.getAttribute('data-id');
        const c = (this.data?.cruise?.arrivals || []).find((x) => x.id === cid);
        if (!c) return;
        const ics = buildIcsCalendarEvent({
          uid: `cruise-${c.id}`,
          title: `🚢 郵輪靠港預警：${c.shipName}（${c.portName}）`,
          startMs: safeNum(c.arrivalMs, Date.now() + 3600000),
          endMs: safeNum(c.departureMs, safeNum(c.arrivalMs, Date.now()) + 8 * 3600000),
          location: `${c.portName || ''} ${formatBerthLabel(c.berth)}`,
          description: `${c.cruiseLine || ''} ‧ ${c.mode || ''} ‧ 預估約 ${fmtNum(c.estPassengers)} 人登岸。\n外溢熱區：${(c.spilloverSpots || []).join('、')}\n聯外交通提醒：${c.transitNote || ''}`,
          alarmMinBefore: 60
        });
        saveIcsCalendarFile(ics, `cruise-${c.arrivalDate || 'schedule'}-${c.portId || 'tw'}.ics`, `${c.shipName}（${c.portName}）`);
        return;
      }
      if (act === 'export-event-ics') {
        const eid = el.getAttribute('data-id');
        const ev = (this.data?.events?.events || []).find((x) => x.id === eid);
        if (!ev) return;
        const ics = buildIcsCalendarEvent({
          uid: `event-${ev.id}`,
          title: `🎤 散場人潮預警：${ev.title}（${ev.venueName}）`,
          startMs: safeNum(ev.startMs, Date.now() + 3600000),
          endMs: safeNum(ev.endMs, safeNum(ev.startMs, Date.now()) + 150 * 60000),
          location: `${ev.venueName || ''}（${ev.city || ''}）`,
          description: `預估人潮：${fmtNum(ev.estCrowd)} 人 ‧ 散場尖峰：${ev.dispersalWindow || ''}\n主要瓶頸站：${ev.primaryStation || ''}\n避雷轉乘決策：${ev.bypassTip || ''}`,
          alarmMinBefore: 60
        });
        saveIcsCalendarFile(ics, `event-${ev.dateStr || 'surge'}-${ev.venueId || 'tw'}.ics`, `${ev.venueName} ${ev.title}`);
        return;
      }
      if (act === 'toggle-autotrack') {
        this.autoTrack = !this.autoTrack;
        if (this.autoTrack) this._startTimers(); else if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = null; }
        // 局部更新按鈕 DOM，不摧毀目前操作中的地圖視角
        const btn = document.getElementById('spAutoTrackBtn');
        if (btn) {
          btn.classList.toggle('sp-btn-emerald', this.autoTrack);
          btn.textContent = this.autoTrack ? '📡 15秒追蹤：開' : '⏸️ 15秒追蹤：關';
        }
        return;
      }
      if (act === 'toggle-map-drag') {
        this.mapDragUnlocked = !this.mapDragUnlocked;
        const mapEl = document.getElementById('spRadarMap');
        if (mapEl) mapEl.classList.toggle('is-touch-locked', !this.mapDragUnlocked);
        if (this._map) {
          if (this._map.dragging) {
            if (this.mapDragUnlocked) this._map.dragging.enable();
            else this._map.dragging.disable();
          }
          if (this._map.touchZoom) {
            if (this.mapDragUnlocked) this._map.touchZoom.enable();
            else this._map.touchZoom.disable();
          }
        }
        const btn = document.getElementById('spMapDragToggle');
        if (btn) btn.textContent = this.mapDragUnlocked ? '🔓 地圖互動中 · 點此恢復滑頁' : '🔒 已鎖定滑頁 · 點此拖曳地圖';
        return;
      }
      if (act === 'jump-foreign') {
        this.closeDetailModal(true);
        if (window.monitorApp && typeof window.monitorApp.switchDomain === 'function') {
          window.monitorApp.switchDomain('tw_foreign');
        }
        return;
      }
      if (act === 'subview') {
        this.setSubView(el.getAttribute('data-val') || 'overview');
        return;
      }
      if (act === 'map-layer') {
        this.mapLayerFilter = el.getAttribute('data-val') || 'all';
        document.querySelectorAll('[data-sp-action="map-layer"]').forEach((b) => {
          b.classList.toggle('active', b.getAttribute('data-val') === this.mapLayerFilter);
        });
        this._updateMapMarkers();
        return;
      }
      if (act === 'map-focus') {
        const lat = parseFloat(el.getAttribute('data-lat'));
        const lon = parseFloat(el.getAttribute('data-lon'));
        const zoom = parseInt(el.getAttribute('data-zoom') || '11', 10);
        const jumpMap = el.getAttribute('data-jump-map') === '1';
        this.closeDetailModal(true);
        if (jumpMap && this.subView !== 'overview') {
          this._pendingMapFocus = Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon, zoom } : null;
          this.setSubView('overview');
        } else if (this._map && Number.isFinite(lat) && Number.isFinite(lon)) {
          this._map.flyTo([lat, lon], zoom, { duration: 0.65 });
        }
        return;
      }
      if (act === 'sky-filter') {
        this.skyFilter = el.getAttribute('data-val') || 'all';
        const pillsWrap = document.getElementById('spSkyPillsWrap');
        if (pillsWrap) pillsWrap.innerHTML = this._renderSkyFilterPillsHtml();
        const wrap = document.getElementById('spSkyListWrap');
        if (wrap) wrap.innerHTML = this._renderSkyCardsHtml();
        const activePill = document.querySelector(`[data-sp-action="sky-filter"][data-val="${CSS.escape ? CSS.escape(this.skyFilter) : this.skyFilter}"]`);
        if (activePill) { try { activePill.focus(); } catch (_) {} }
        return;
      }
      if (act === 'clear-sky-search') {
        this.skyQuery = '';
        const inp = document.getElementById('spSkySearchInput');
        if (inp) { inp.value = ''; inp.focus(); }
        const clr = document.querySelector('[data-sp-action="clear-sky-search"]');
        if (clr) clr.hidden = true;
        const wrap = document.getElementById('spSkyListWrap');
        if (wrap) wrap.innerHTML = this._renderSkyCardsHtml();
        return;
      }
      if (act === 'cruise-port') {
        this.cruisePortFilter = el.getAttribute('data-val') || 'all';
        this.render();
        const activePill = document.querySelector(`[data-sp-action="cruise-port"][data-val="${CSS.escape ? CSS.escape(this.cruisePortFilter) : this.cruisePortFilter}"]`);
        if (activePill) { try { activePill.focus(); } catch (_) {} }
        return;
      }
      if (act === 'event-filter') {
        this.eventFilter = el.getAttribute('data-val') || 'all';
        this.render();
        const activePill = document.querySelector(`[data-sp-action="event-filter"][data-val="${CSS.escape ? CSS.escape(this.eventFilter) : this.eventFilter}"]`);
        if (activePill) { try { activePill.focus(); } catch (_) {} }
        return;
      }
      if (act === 'clear-event-search') {
        this.eventQuery = '';
        const inp = document.getElementById('spEventSearchInput');
        if (inp) { inp.value = ''; inp.focus(); }
        const clr = document.querySelector('[data-sp-action="clear-event-search"]');
        if (clr) clr.hidden = true;
        const wrap = document.getElementById('spEventListWrap');
        if (wrap) wrap.innerHTML = this._renderEventCardsHtml(this._getFilteredEvents());
        return;
      }
      if (act === 'open-plane') { this.openPlaneDetail(el.getAttribute('data-id')); return; }
      if (act === 'open-cruise') { this.openCruiseDetail(el.getAttribute('data-id')); return; }
      if (act === 'open-port') { this.openPortDetail(el.getAttribute('data-id')); return; }
      if (act === 'open-event') { this.openEventDetail(el.getAttribute('data-id')); return; }
      if (act === 'open-venue') { this.openVenueDetail(el.getAttribute('data-id')); return; }
      if (act === 'open-cam') {
        const tLat = safeNum(el.getAttribute('data-lat'), NaN);
        const tLon = safeNum(el.getAttribute('data-lon'), NaN);
        this._openNearbyCameraByKeywords(el.getAttribute('data-keywords'), tLat, tLon);
        return;
      }
      if (act === 'open-alert') {
        const type = el.getAttribute('data-type');
        const id = el.getAttribute('data-id');
        if (type === 'event') this.openEventDetail(id);
        else if (type === 'cruise') this.openCruiseDetail(id);
        else if (type === 'aircraft') this.openPlaneDetail(id);
      }
    },

    _bindDelegatedEvents(sec) {
      if (this._delegated) return;
      this._delegated = true;
      sec.addEventListener('click', (e) => {
        const el = e.target.closest('[data-sp-action]');
        if (el) this._handleAction(el);
      });
      sec.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          const el = e.target.closest('[data-sp-action][role="button"]');
          if (el) {
            e.preventDefault();
            this._handleAction(el);
          }
        }
      });
      sec.addEventListener('change', (e) => {
        if (e.target && e.target.id === 'spSkySortSelect') {
          this.skySort = e.target.value || 'recommended';
          const wrap = document.getElementById('spSkyListWrap');
          if (wrap) wrap.innerHTML = this._renderSkyCardsHtml();
        } else if (e.target && e.target.id === 'spEventSortSelect') {
          this.eventSort = e.target.value || 'soonest';
          const wrap = document.getElementById('spEventListWrap');
          if (wrap) wrap.innerHTML = this._renderEventCardsHtml(this._getFilteredEvents());
        }
      });
      sec.addEventListener('compositionstart', () => { this._composing = true; });
      sec.addEventListener('compositionend', (e) => {
        this._composing = false;
        this._applySearchInput(e.target, sec);
      });
      sec.addEventListener('input', (e) => {
        if (this._composing) return;
        const target = e.target;
        if (this._searchTimer) clearTimeout(this._searchTimer);
        this._searchTimer = setTimeout(() => this._applySearchInput(target, sec), 140);
      });
    },

    _applySearchInput(target, sec) {
      if (!target) return;
      if (target.id === 'spSkySearchInput') {
        this.skyQuery = target.value || '';
        const clr = sec.querySelector('[data-sp-action="clear-sky-search"]');
        if (clr) clr.hidden = !this.skyQuery;
        const wrap = document.getElementById('spSkyListWrap');
        if (wrap) wrap.innerHTML = this._renderSkyCardsHtml();
      } else if (target.id === 'spEventSearchInput') {
        this.eventQuery = target.value || '';
        const clr = sec.querySelector('[data-sp-action="clear-event-search"]');
        if (clr) clr.hidden = !this.eventQuery;
        const wrap = document.getElementById('spEventListWrap');
        if (wrap) wrap.innerHTML = this._renderEventCardsHtml(this._getFilteredEvents());
      }
    }
  };

  window.SkyPulseApp = SkyPulseController;
  if (window._pendingSkyPulseMount) {
    window._pendingSkyPulseMount = false;
    SkyPulseController.mount(window._pendingSkyPulseSub || 'overview');
  }
})();
