'use strict';

/**
 * ============================================================================
 * 台灣天空飛機 × 國際郵輪靠港 × 演唱會散場爆量預警 (Sky & Surge Radar)
 * 前端互動指揮中心：
 * - 4 大視圖：全台戰情總覽地圖 / 台灣天空飛機雷達 / 國際郵輪靠港預警 / 演唱會散場爆量預警
 * - 真實 Leaflet 戰術地圖（自轉航向飛機圖標＋郵輪港徽章＋12 大場館爆量燈號，深／淺色圖磚自動同步）
 * - 15 秒即時航機自動追蹤（支援本機伺服器即時 API 與靜態快照無縫雙模式）
 * - 全物件點擊詳情彈窗（#spDetailModal），一鍵連動周邊即時監視器與「國際旅人」模組
 * ============================================================================
 */
(function initSkyPulseApp() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeExternalUrl(url) {
    const s = String(url || '').trim();
    if (/^https?:\/\//i.test(s)) return s;
    return '#';
  }

  function fmtNum(n) {
    return Number.isFinite(Number(n)) ? Number(n).toLocaleString('en-US') : '—';
  }

  function fmtTimeShort(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    try {
      return d.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Asia/Taipei' });
    } catch (_) {
      return d.toTimeString().slice(0, 8);
    }
  }

  function isLightTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light';
  }

  function planeColorFor(a) {
    if (a.isCargo) return '#a78bfa';
    if (a.phase === 'approach' || a.phase === 'low') return '#22d3ee';
    if (a.phase === 'climb') return '#fb923c';
    if (a.phase === 'ground') return '#94a3b8';
    return '#60a5fa';
  }

  function buildPlaneSvgHtml(a) {
    const color = planeColorFor(a);
    const rot = Number.isFinite(Number(a.track)) ? Number(a.track) : 0;
    const tag = escapeHtml(a.iataFlightNo || a.callsign || '');
    return `<div class="sp-plane-wrap" title="${escapeHtml(`${a.flag} ${a.iataFlightNo} ${a.airline} · ${a.phaseLabel}`)}">
      <svg class="sp-plane-svg" viewBox="0 0 24 24" style="transform:rotate(${rot}deg);" fill="${color}">
        <path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z"/>
      </svg>
      <span class="sp-plane-tag">${tag}</span>
    </div>`;
  }

  const SkyPulseController = {
    mounted: false,
    loading: false,
    data: null,
    subView: 'overview',
    mapLayerFilter: 'all', // all | sky | cruise | events
    skyFilter: 'all',      // all | qingpu | TPE | TSA | KHH | RMQ | approach | climb | cargo
    skyQuery: '',
    cruisePortFilter: 'all',
    eventFilter: 'all',    // all | active | mega | north | central | south | intl
    eventQuery: '',
    autoTrack: true,
    _pollTimer: null,
    _map: null,
    _tileLayer: null,
    _planeLayer: null,
    _portLayer: null,
    _venueLayer: null,
    _themeObserver: null,
    _keydownBound: false,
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

    mount(initialSub) {
      const sec = document.getElementById('skyPulseSection');
      if (!sec) return;
      if (initialSub && ['overview', 'sky', 'cruise', 'events'].includes(initialSub)) {
        this.subView = initialSub;
      }
      this.mounted = true;
      this._ensureModalDom();
      this._bindDelegatedEvents(sec);
      this._bindGlobalKeydown();
      this._observeThemeChanges();

      if (!this.data) {
        this.renderLoading(sec);
        this.loadData(false);
      } else {
        this.render();
        this._refreshAircraftLive();
      }
      this._startAutoPoll();
    },

    unmount() {
      this.mounted = false;
      this._stopAutoPoll();
      this.closeDetailModal();
      this._destroyMap();
    },

    _startAutoPoll() {
      this._stopAutoPoll();
      if (!this.autoTrack || !this.mounted) return;
      this._pollTimer = setInterval(() => {
        if (!this.mounted || document.hidden || !this.autoTrack) return;
        if (this.subView === 'overview' || this.subView === 'sky') {
          this._refreshAircraftLive();
        }
      }, 15000);
    },

    _stopAutoPoll() {
      if (this._pollTimer) {
        clearInterval(this._pollTimer);
        this._pollTimer = null;
      }
    },

    async loadData(forceRefresh = false) {
      if (this.loading) return;
      this.loading = true;
      const isHttp = /^https?:$/i.test(window.location.protocol);
      let loaded = null;

      // 1. 優先嘗試本機伺服器即時 API（含即時 15 秒 ADS-B 與官方船期／演出）
      if (isHttp && !/github\.io$/i.test(window.location.hostname)) {
        try {
          const url = `/api/sky-pulse/overview${forceRefresh ? '?refresh=1' : ''}`;
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 11000);
          const r = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
          clearTimeout(t);
          if (r.ok) {
            const j = await r.json();
            if (j && (j.sky || j.cruise || j.events)) loaded = j;
          }
        } catch (_) {}
      }

      // 2. 無縫備援同源靜態快照（GitHub Pages / Android WebView 離線瞬開）
      if (!loaded) {
        try {
          const r = await fetch(`data/sky-pulse.json?t=${Math.floor(Date.now() / 60000)}`, { cache: 'no-store' });
          if (r.ok) loaded = await r.json();
        } catch (_) {}
      }

      this.loading = false;
      if (loaded) {
        this.data = loaded;
        this.render();
      } else {
        const sec = document.getElementById('skyPulseSection');
        if (sec) {
          sec.innerHTML = `<div class="sp-panel"><div class="sp-empty-box">⚠️ 暫時無法載入海空與散場雷達資料，請點擊下方按鈕重試。<br><br><button type="button" class="sp-btn sp-btn-primary" data-sp-action="refresh">🔄 重新載入</button></div></div>`;
        }
      }
    },

    async _refreshAircraftLive() {
      const isHttp = /^https?:$/i.test(window.location.protocol);
      if (!isHttp || /github\.io$/i.test(window.location.hostname)) return;
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 8000);
        const r = await fetch('/api/sky-pulse/aircraft', { signal: ctrl.signal, cache: 'no-store' });
        clearTimeout(t);
        if (!r.ok) return;
        const j = await r.json();
        if (j && j.sky && Array.isArray(j.sky.aircraft) && this.data) {
          this.data.sky = j.sky;
          // 更新航機 KPI 與地圖圖層，不打斷使用者滾動或彈窗
          const kpiEl = document.getElementById('spKpiSkyVal');
          if (kpiEl) kpiEl.textContent = `${j.sky.totalInTaiwanFir} 架`;
          const kpiSub = document.getElementById('spKpiSkyHint');
          if (kpiSub) kpiSub.textContent = `桃園青埔低空 ${j.sky.nearQingpuCount} 架 ‧ 進場 ${j.sky.approachingCount} 架 ‧ 更新 ${fmtTimeShort(j.sky.updatedAt)}`;
          const badgeEl = document.getElementById('spBadgeSky');
          if (badgeEl) badgeEl.textContent = `${j.sky.totalInTaiwanFir} 架`;
          if (this.subView === 'overview' && this._map) {
            this._updateMapMarkers();
          } else if (this.subView === 'sky') {
            const listEl = document.getElementById('spSkyListWrap');
            if (listEl) listEl.innerHTML = this._renderSkyCardsHtml();
          }
        }
      } catch (_) {}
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

      // 若切離地圖視圖先妥善銷毀舊 Leaflet 實例，避免孤立節點
      if (this.subView !== 'overview') {
        this._destroyMap();
      }

      const sky = this.data.sky || {};
      const cruise = this.data.cruise || {};
      const events = this.data.events || {};
      const alerts = Array.isArray(this.data.alerts) ? this.data.alerts : [];
      const hasCritical = alerts.some((a) => a.level === 'critical') || (events.surgeNowCount || 0) > 0;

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
              <button type="button" class="sp-btn ${this.autoTrack ? 'sp-btn-emerald' : ''}" data-sp-action="toggle-autotrack" title="每 15 秒自動更新台灣上空飛機位置">
                ${this.autoTrack ? '📡 15秒追蹤：開' : '⏸️ 15秒追蹤：關'}
              </button>
              <button type="button" class="sp-btn sp-btn-primary" data-sp-action="refresh">🔄 即時同步</button>
              <button type="button" class="sp-btn" data-sp-action="jump-foreign">🌍 國際旅人</button>
            </div>
          </div>

          <div class="sp-kpi-grid">
            <button type="button" class="sp-kpi-card ${this.subView === 'sky' ? 'is-active' : ''}" data-sp-action="subview" data-val="sky">
              <span class="sp-kpi-label"><span>✈️ 台灣空域即時航機</span><span>→</span></span>
              <span id="spKpiSkyVal" class="sp-kpi-val is-cyan">${fmtNum(sky.totalInTaiwanFir || 0)} 架</span>
              <span id="spKpiSkyHint" class="sp-kpi-hint">桃園青埔低空 ${fmtNum(sky.nearQingpuCount || 0)} 架 ‧ 進場 ${fmtNum(sky.approachingCount || 0)} 架 ‧ ${escapeHtml(fmtTimeShort(sky.updatedAt))}</span>
            </button>
            <button type="button" class="sp-kpi-card ${this.subView === 'cruise' ? 'is-active' : ''}" data-sp-action="subview" data-val="cruise">
              <span class="sp-kpi-label"><span>🚢 國際郵輪靠港預報</span><span>→</span></span>
              <span class="sp-kpi-val is-emerald">${fmtNum(cruise.upcomingCount || 0)} 航次</span>
              <span class="sp-kpi-hint">預估登岸 ${fmtNum(cruise.totalEstPassengers || 0)} 人${cruise.dockedNowCount ? ` ‧ ⚓ ${cruise.dockedNowCount} 艘在港` : ' ‧ 臺灣港務公司官方船期'}</span>
            </button>
            <button type="button" class="sp-kpi-card ${this.subView === 'events' ? 'is-active' : ''}" data-sp-action="subview" data-val="events">
              <span class="sp-kpi-label"><span>🎤 場館演出＆散場預警</span><span>→</span></span>
              <span class="sp-kpi-val ${events.surgeNowCount ? 'is-rose' : 'is-amber'}">${fmtNum(events.totalUpcoming || 0)} 場</span>
              <span class="sp-kpi-hint">${events.surgeNowCount ? `🔥 現正進／散場 ${events.surgeNowCount} 場` : `今日 ${events.todayCount || 0} 場`} ‧ 萬人巨蛋級 ${fmtNum(events.megaUpcomingCount || 0)} 場</span>
            </button>
            <button type="button" class="sp-kpi-card ${this.subView === 'overview' ? 'is-active' : ''}" data-sp-action="subview" data-val="overview">
              <span class="sp-kpi-label"><span>🗺️ 全台即時雷達總覽</span><span>→</span></span>
              <span class="sp-kpi-val ${hasCritical ? 'is-rose' : 'is-cyan'}">${fmtNum(alerts.length)} 則警報</span>
              <span class="sp-kpi-hint">台灣時間 ${escapeHtml(this.data.taiwanClock || fmtTimeShort(this.data.generatedAt))} ‧ 點擊地圖物件看詳情</span>
            </button>
          </div>

          <div class="sp-source-strip">
            <span class="sp-source-pill">✈️ ${escapeHtml(sky.provider || 'ADSB.lol')}</span>
            <span class="sp-source-pill">🚢 臺灣港務公司官方郵輪網</span>
            <span class="sp-source-pill">🏟️ 臺北小巨蛋官方檔期</span>
            <span class="sp-source-pill">🎼 文化部全國展演 Open Data</span>
            <span class="sp-source-pill">📰 大巨蛋／世運／青埔即時快訊</span>
          </div>
        </header>

        <div class="sp-subnav-wrap">
          <nav class="sp-subnav-bar" aria-label="海空與散場雷達子分頁">
            <button type="button" class="sp-subnav-btn ${this.subView === 'overview' ? 'active' : ''}" data-sp-action="subview" data-val="overview">
              <span>🗺️ 全台戰情地圖</span>
              <span class="sp-subnav-badge">${alerts.length} 警訊</span>
            </button>
            <button type="button" class="sp-subnav-btn ${this.subView === 'sky' ? 'active' : ''}" data-sp-action="subview" data-val="sky">
              <span>✈️ 台灣天空飛機</span>
              <span id="spBadgeSky" class="sp-subnav-badge">${sky.totalInTaiwanFir || 0} 架</span>
            </button>
            <button type="button" class="sp-subnav-btn ${this.subView === 'cruise' ? 'active' : ''}" data-sp-action="subview" data-val="cruise">
              <span>🚢 國際郵輪靠港</span>
              <span class="sp-subnav-badge">${cruise.upcomingCount || 0} 航次</span>
            </button>
            <button type="button" class="sp-subnav-btn ${this.subView === 'events' ? 'active' : ''}" data-sp-action="subview" data-val="events">
              <span>🎤 演唱會散場預警</span>
              <span class="sp-subnav-badge">${events.totalUpcoming || 0} 場</span>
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
        requestAnimationFrame(() => this._initOrRefreshMap());
      }
    },

    // ------------------------------------------------------------------------
    // 分頁 1：全台戰情總覽地圖
    // ------------------------------------------------------------------------
    _renderOverviewHtml() {
      const alerts = Array.isArray(this.data.alerts) ? this.data.alerts : [];
      const layerOpts = [
        { id: 'all', label: '🌐 全部圖層' },
        { id: 'sky', label: '✈️ 只看飛機' },
        { id: 'cruise', label: '🚢 只看郵輪港' },
        { id: 'events', label: '🎤 只看 12 爆量場館' }
      ];
      return `
        ${alerts.length ? `
          <section class="sp-alert-grid" aria-label="即時海空與散場戰情警報">
            ${alerts.map((al) => `
              <button type="button" class="sp-alert-card is-${escapeHtml(al.level || 'info')}"
                data-sp-action="open-alert" data-type="${escapeHtml(al.type || '')}" data-id="${escapeHtml(al.targetId || '')}">
                <div class="sp-alert-title">${escapeHtml(al.icon || '⚡')} ${escapeHtml(al.title)}</div>
                <div class="sp-alert-detail">${escapeHtml(al.detail)}</div>
              </button>
            `).join('')}
          </section>
        ` : ''}

        <section class="sp-panel" aria-label="台灣即時海空與爆量場館互動雷達地圖">
          <div class="sp-panel-head">
            <div>
              <h3 class="sp-panel-title">🗺️ 台灣即時海空 × 12 大爆量場館戰術雷達圖</h3>
              <div class="sp-panel-sub">點擊任一飛機圖標、郵輪港口或演唱會場館，立即展開完整飛行參數／登岸外溢／散場疏運與周邊即時鏡頭</div>
            </div>
            <div class="sp-pill-strip" style="flex:0 1 auto;">
              ${layerOpts.map((o) => `
                <button type="button" class="sp-pill ${this.mapLayerFilter === o.id ? 'active' : ''}" data-sp-action="map-layer" data-val="${o.id}">${o.label}</button>
              `).join('')}
            </div>
          </div>

          <div class="sp-toolbar">
            <div class="sp-pill-strip">
              <button type="button" class="sp-btn sp-btn-sm" data-sp-action="map-focus" data-lat="23.8" data-lon="121.0" data-zoom="7">🇹🇼 全台視角</button>
              <button type="button" class="sp-btn sp-btn-sm sp-btn-primary" data-sp-action="map-focus" data-lat="25.04" data-lon="121.22" data-zoom="11">🛫 桃園青埔 TPE ＆ A19</button>
              <button type="button" class="sp-btn sp-btn-sm" data-sp-action="map-focus" data-lat="25.05" data-lon="121.55" data-zoom="12">🏙️ 台北大巨蛋／小巨蛋／松山</button>
              <button type="button" class="sp-btn sp-btn-sm" data-sp-action="map-focus" data-lat="25.135" data-lon="121.742" data-zoom="12">⚓ 基隆郵輪港</button>
              <button type="button" class="sp-btn sp-btn-sm" data-sp-action="map-focus" data-lat="22.64" data-lon="120.31" data-zoom="11">🏟️ 高雄世運＆港區</button>
            </div>
          </div>

          <div id="spRadarMap" class="sp-map-box"></div>

          <div class="sp-map-legend">
            <span class="sp-legend-item"><span class="sp-legend-dot" style="background:#22d3ee;"></span>進場降落／低空飛越</span>
            <span class="sp-legend-item"><span class="sp-legend-dot" style="background:#fb923c;"></span>起飛爬升中</span>
            <span class="sp-legend-item"><span class="sp-legend-dot" style="background:#60a5fa;"></span>高空巡航</span>
            <span class="sp-legend-item"><span class="sp-legend-dot" style="background:#a78bfa;"></span>國際貨機</span>
            <span class="sp-legend-item"><span class="sp-legend-dot" style="background:#10b981;"></span>郵輪商港（綠框＝近期有船靠泊）</span>
            <span class="sp-legend-item"><span class="sp-legend-dot" style="background:#e11d48;"></span>演唱會／賽事場館（紅框＝進散場進行中）</span>
          </div>
        </section>
      `;
    },

    // ------------------------------------------------------------------------
    // 分頁 2：台灣天空即時飛機雷達
    // ------------------------------------------------------------------------
    _getFilteredAircraft() {
      const list = Array.isArray(this.data?.sky?.aircraft) ? this.data.sky.aircraft : [];
      const q = this.skyQuery.trim().toLowerCase();
      return list.filter((a) => {
        if (this.skyFilter === 'qingpu' && !a.isNearQingpu) return false;
        if (['TPE', 'TSA', 'KHH', 'RMQ'].includes(this.skyFilter) && !(a.nearestAirport === this.skyFilter && a.distToAirportKm <= 65)) return false;
        if (this.skyFilter === 'approach' && !(a.phase === 'approach' || a.phase === 'low')) return false;
        if (this.skyFilter === 'climb' && a.phase !== 'climb') return false;
        if (this.skyFilter === 'cargo' && !a.isCargo) return false;
        if (q) {
          const hay = `${a.callsign} ${a.iataFlightNo} ${a.airline} ${a.aircraftType} ${a.aircraftModel} ${a.registration} ${a.nearestAirport} ${a.routeMatched?.remoteName || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
    },

    _renderSkyCardsHtml() {
      const list = this._getFilteredAircraft();
      if (!list.length) {
        return `<div class="sp-empty-box">目前篩選條件下無空中航機，建議切換為「全台灣空域」或清空搜尋關鍵字。</div>`;
      }
      return `
        <div class="sp-card-grid">
          ${list.map((a) => {
            const altStr = a.altFt !== null ? `${fmtNum(a.altFt)} ft` : '—';
            const spdStr = a.speedKmh !== null ? `${fmtNum(a.speedKmh)} km/h` : '—';
            const vr = Number(a.vRateFpm || 0);
            const vrStr = vr > 150 ? `↗ +${vr}` : (vr < -150 ? `↘ ${vr}` : '→ 平飛');
            const rt = a.routeMatched;
            return `
              <article class="sp-item-card ${a.phase === 'approach' || a.phase === 'low' ? 'is-approach' : ''}">
                <div class="sp-card-top">
                  <div>
                    <div class="sp-card-title" tabindex="0" role="button" data-sp-action="open-plane" data-id="${escapeHtml(a.hex)}">
                      ${escapeHtml(a.flag)} ${escapeHtml(a.iataFlightNo)} ‧ ${escapeHtml(a.airline)}
                    </div>
                    <div class="sp-card-sub">
                      呼號 ${escapeHtml(a.callsign)}${a.registration ? ` ‧ 機身 ${escapeHtml(a.registration)}` : ''}${a.aircraftModel ? ` ‧ ${escapeHtml(a.aircraftModel)}` : ''}
                    </div>
                  </div>
                  <span class="sp-badge ${a.phase === 'approach' || a.phase === 'low' ? 'is-cyan' : a.phase === 'climb' ? 'is-amber' : a.isCargo ? 'is-violet' : ''}">
                    ${escapeHtml(a.phaseLabel)}
                  </span>
                </div>

                ${rt ? `
                  <div class="sp-tip-box">
                    🛫 <strong>命中機場班表</strong>：${rt.dir === 'in' ? `${escapeHtml(rt.remoteName || rt.remoteIata)} → ${escapeHtml(rt.twAirport)}` : `${escapeHtml(rt.twAirport)} → ${escapeHtml(rt.remoteName || rt.remoteIata)}`}
                    ${rt.terminal ? `（${escapeHtml(rt.terminal)}${rt.gate ? ` 登機門 ${escapeHtml(rt.gate)}` : ''}）` : ''}
                    ${rt.estimatedTime || rt.scheduledTime ? `‧ 表定／預估 ${escapeHtml(rt.estimatedTime || rt.scheduledTime)}` : ''}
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
                  <span class="sp-badge">📍 距 ${escapeHtml(a.nearestAirportName)} ${a.distToAirportKm} km</span>
                  <span class="sp-badge">🧭 航向 ${a.track}°</span>
                  ${a.isNearQingpu ? '<span class="sp-badge is-cyan">✨ 桃園青埔觀機圈</span>' : ''}
                  ${a.isOverTaipei ? '<span class="sp-badge is-amber">🏙️ 台北市區上空</span>' : ''}
                </div>

                <div class="sp-card-actions">
                  <button type="button" class="sp-btn sp-btn-sm sp-btn-primary" data-sp-action="open-plane" data-id="${escapeHtml(a.hex)}">🔎 航機雷達詳情</button>
                  <button type="button" class="sp-btn sp-btn-sm" data-sp-action="map-focus" data-lat="${a.lat}" data-lon="${a.lon}" data-zoom="11" data-jump-map="1">🗺️ 地圖追蹤</button>
                  <button type="button" class="sp-btn sp-btn-sm" data-sp-action="open-cam" data-keywords="${escapeHtml(a.nearestAirport === 'TPE' ? '桃園,青埔,機場' : a.nearestAirport === 'TSA' ? '台北,大直,松山' : a.nearestAirport === 'KHH' ? '高雄,小港,愛河' : '台中,高美')}">📹 看周邊鏡頭</button>
                </div>
              </article>
            `;
          }).join('')}
        </div>
      `;
    },

    _renderSkyViewHtml() {
      const sky = this.data.sky || {};
      const byAp = sky.byAirport || {};
      const filters = [
        { id: 'all', label: `全台灣空域 (${sky.totalInTaiwanFir || 0})` },
        { id: 'qingpu', label: `🔥 桃園青埔觀機圈 (${sky.nearQingpuCount || 0})` },
        { id: 'TPE', label: `🛬 桃機 TPE (${byAp.TPE || 0})` },
        { id: 'TSA', label: `🏙️ 松山 TSA (${byAp.TSA || 0})` },
        { id: 'KHH', label: `⚓ 小港 KHH (${byAp.KHH || 0})` },
        { id: 'RMQ', label: `🏔️ 台中 RMQ (${byAp.RMQ || 0})` },
        { id: 'approach', label: `🛬 進場降落中 (${sky.approachingCount || 0})` },
        { id: 'climb', label: `🛫 起飛爬升 (${sky.climbingCount || 0})` },
        { id: 'cargo', label: '📦 珍寶貨機' }
      ];
      return `
        <section class="sp-panel">
          <div class="sp-panel-head">
            <div>
              <h3 class="sp-panel-title">✈️ 台灣天空即時 ADS-B 飛機雷達（青埔抬頭觀機 × 全台進離場）</h3>
              <div class="sp-panel-sub">資料來源：${escapeHtml(sky.provider || 'ADSB.lol')} ‧ 每 15 秒即時更新位置、高度、航速與爬升率</div>
            </div>
          </div>

          <div class="sp-toolbar">
            <div class="sp-pill-strip">
              ${filters.map((f) => `
                <button type="button" class="sp-pill ${this.skyFilter === f.id ? 'active' : ''}" data-sp-action="sky-filter" data-val="${f.id}">${escapeHtml(f.label)}</button>
              `).join('')}
            </div>
            <div class="sp-search-wrap">
              <span class="sp-search-icon" aria-hidden="true">🔍</span>
              <input id="spSkySearchInput" type="search" class="sp-search-input" value="${escapeHtml(this.skyQuery)}" placeholder="搜尋班號／航空／機型（如 星宇、A35、B748）" aria-label="搜尋台灣空域航機" />
              <button type="button" class="sp-search-clear" data-sp-action="clear-sky-search" aria-label="清除搜尋" ${this.skyQuery ? '' : 'hidden'}>×</button>
            </div>
          </div>

          <div id="spSkyListWrap">
            ${this._renderSkyCardsHtml()}
          </div>
        </section>
      `;
    },

    // ------------------------------------------------------------------------
    // 分頁 3：台灣國際郵輪靠港預警
    // ------------------------------------------------------------------------
    _renderCruiseViewHtml() {
      const cruise = this.data.cruise || {};
      const arrivals = Array.isArray(cruise.arrivals) ? cruise.arrivals : [];
      const ports = Array.isArray(cruise.ports) ? cruise.ports : [];
      const news = Array.isArray(cruise.news) ? cruise.news : [];
      const filtered = arrivals.filter((c) => this.cruisePortFilter === 'all' || c.portId === this.cruisePortFilter);

      const portOpts = [
        { id: 'all', label: `全部七大商港 (${arrivals.length})` },
        { id: 'keelung', label: `⚓ 基隆港 (${arrivals.filter((c) => c.portId === 'keelung').length})` },
        { id: 'kaohsiung', label: `🌴 高雄港 (${arrivals.filter((c) => c.portId === 'kaohsiung').length})` },
        { id: 'hualien', label: `🌊 花蓮港 (${arrivals.filter((c) => c.portId === 'hualien').length})` },
        { id: 'penghu', label: `🐚 澎湖港 (${arrivals.filter((c) => c.portId === 'penghu').length})` }
      ];

      return `
        <section class="sp-panel">
          <div class="sp-panel-head">
            <div>
              <h3 class="sp-panel-title">🚢 臺灣港務公司官方郵輪靠港預報（登岸爆量＆景點外溢預警）</h3>
              <div class="sp-panel-sub">直連臺灣港務公司官方船期預報，預先掌握大型郵輪母港／掛靠港時間、碼頭、載客規模與周邊觀光外溢衝擊</div>
            </div>
            <a class="sp-btn sp-btn-sm" href="https://cruise.twport.com.tw/Articles.aspx?a=2587&l=1" target="_blank" rel="noopener noreferrer">🔗 港務公司官方船期表 ↗</a>
          </div>

          <div class="sp-toolbar">
            <div class="sp-pill-strip">
              ${portOpts.map((p) => `
                <button type="button" class="sp-pill ${this.cruisePortFilter === p.id ? 'active' : ''}" data-sp-action="cruise-port" data-val="${p.id}">${escapeHtml(p.label)}</button>
              `).join('')}
            </div>
          </div>

          ${filtered.length ? `
            <div class="sp-card-grid is-two">
              ${filtered.map((c) => `
                <article class="sp-item-card ${c.status === 'docked' ? 'is-docked' : c.surgeLevel === 'extreme' ? 'is-extreme' : 'is-high'}">
                  <div class="sp-card-top">
                    <div>
                      <div class="sp-card-title" tabindex="0" role="button" data-sp-action="open-cruise" data-id="${escapeHtml(c.id)}">
                        🚢 ${escapeHtml(c.shipName)}
                      </div>
                      <div class="sp-card-sub">${escapeHtml(c.cruiseLine)} ‧ ${escapeHtml(c.portName)} ${escapeHtml(c.berth)}碼頭</div>
                    </div>
                    <span class="sp-badge ${c.status === 'docked' ? 'is-rose' : c.status === 'tomorrow' || c.status === 'today' ? 'is-amber' : 'is-cyan'}">
                      ${escapeHtml(c.statusLabel)}
                    </span>
                  </div>

                  <div class="sp-badge-row">
                    <span class="sp-badge ${c.surgeLevel === 'extreme' ? 'is-rose' : 'is-emerald'}">${escapeHtml(c.surgeLabel)}</span>
                    <span class="sp-badge">${c.isTransitCall ? '🌍 國際掛靠港（整日岸上觀光）' : '🏠 台灣母港（登離船車潮高峰）'}</span>
                    <span class="sp-badge">⚖️ ${(c.tonnage / 10000).toFixed(1)} 萬噸</span>
                  </div>

                  <div class="sp-metrics-row">
                    <div class="sp-metric-cell">
                      <div class="sp-metric-k">到港時間</div>
                      <div class="sp-metric-v">${escapeHtml(c.arrivalDate.slice(5))} ${escapeHtml(c.arrivalTime)}</div>
                    </div>
                    <div class="sp-metric-cell">
                      <div class="sp-metric-k">離港時間</div>
                      <div class="sp-metric-v">${escapeHtml(c.departureDate.slice(5))} ${escapeHtml(c.departureTime)}</div>
                    </div>
                    <div class="sp-metric-cell">
                      <div class="sp-metric-k">航程（上港→下港）</div>
                      <div class="sp-metric-v">${escapeHtml(c.prevPort || '—')} → ${escapeHtml(c.nextPort || '—')}</div>
                    </div>
                  </div>

                  <div class="sp-tip-box ${c.surgeLevel === 'extreme' ? 'is-warn' : ''}">
                    <strong>外溢熱區提醒</strong>：${escapeHtml(c.highlight)}<br>
                    <strong>首波湧入景點</strong>：${escapeHtml((c.spilloverSpots || []).join(' ‧ '))}
                  </div>

                  <div class="sp-card-actions">
                    <button type="button" class="sp-btn sp-btn-sm sp-btn-primary" data-sp-action="open-cruise" data-id="${escapeHtml(c.id)}">🔎 靠港疏運全詳情</button>
                    <button type="button" class="sp-btn sp-btn-sm" data-sp-action="open-cam" data-keywords="${escapeHtml((c.camKeywords || []).join(','))}">📹 看港口／九份即時影像</button>
                    <button type="button" class="sp-btn sp-btn-sm" data-sp-action="jump-foreign">🌍 看國際旅人動態</button>
                  </div>
                </article>
              `).join('')}
            </div>
          ` : `<div class="sp-empty-box">目前此商港近期暫無官方公告之靠泊船期，您可切換至「全部七大商港」查看基隆港近期大型郵輪靠港預報。</div>`}
        </section>

        <section class="sp-panel">
          <div class="sp-panel-head">
            <div>
              <h3 class="sp-panel-title">⚓ 台灣七大郵輪商港交通＆外溢情報總覽</h3>
              <div class="sp-panel-sub">點擊任一港區可展開碼頭接駁、高鐵／台鐵轉乘與周邊即時鏡頭</div>
            </div>
          </div>
          <div class="sp-card-grid">
            ${ports.map((p) => `
              <article class="sp-item-card ${p.upcomingCount > 0 ? 'is-docked' : ''}">
                <div class="sp-card-top">
                  <div>
                    <div class="sp-card-title" tabindex="0" role="button" data-sp-action="open-port" data-id="${escapeHtml(p.id)}">⚓ ${escapeHtml(p.name)}（${escapeHtml(p.city)}）</div>
                    <div class="sp-card-sub">${escapeHtml(p.berths)}</div>
                  </div>
                  <span class="sp-badge ${p.upcomingCount > 0 ? 'is-emerald' : ''}">${p.upcomingCount > 0 ? `近期 ${p.upcomingCount} 航次` : '近期無預報'}</span>
                </div>
                ${p.nextShip ? `
                  <div class="sp-tip-box">下一艘：<strong>${escapeHtml(p.nextShip.shipName)}</strong>（${escapeHtml(p.nextShip.statusLabel)} ‧ 約 ${fmtNum(p.nextShip.estPassengers)} 人）</div>
                ` : `<div class="sp-card-sub">${escapeHtml(p.transitNote)}</div>`}
                <div class="sp-card-actions">
                  <button type="button" class="sp-btn sp-btn-sm sp-btn-primary" data-sp-action="open-port" data-id="${escapeHtml(p.id)}">🔎 港區攻略</button>
                  <button type="button" class="sp-btn sp-btn-sm" data-sp-action="map-focus" data-lat="${p.lat}" data-lon="${p.lon}" data-zoom="12" data-jump-map="1">🗺️ 地圖定位</button>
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
                <div class="sp-panel-sub">掌握榮耀號、鑽石公主號、探索星號等大型國際郵輪最新航線與靠港動態</div>
              </div>
            </div>
            <div class="sp-news-list">
              ${news.map((n) => `
                <a class="sp-news-item" href="${escapeHtml(safeExternalUrl(n.url))}" target="_blank" rel="noopener noreferrer">
                  <div class="sp-news-title">${escapeHtml(n.title)}</div>
                  <div class="sp-news-meta"><span>📰 ${escapeHtml(n.source)}</span><span>‧</span><span>${escapeHtml(String(n.publishedAt || '').slice(0, 10))}</span></div>
                </a>
              `).join('')}
            </div>
          </section>
        ` : ''}
      `;
    },

    // ------------------------------------------------------------------------
    // 分頁 4：全台演唱會＆大型賽事散場爆量預警
    // ------------------------------------------------------------------------
    _getFilteredEvents() {
      const list = Array.isArray(this.data?.events?.events) ? this.data.events.events : [];
      const q = this.eventQuery.trim().toLowerCase();
      return list.filter((ev) => {
        if (this.eventFilter === 'active' && !(ev.surgeNow || ev.phase === 'today' || ev.phase === 'tomorrow')) return false;
        if (this.eventFilter === 'mega' && (ev.estCrowd || 0) < 10000) return false;
        if (['north', 'central', 'south'].includes(this.eventFilter) && ev.region !== this.eventFilter) return false;
        if (this.eventFilter === 'intl' && !ev.isInternational) return false;
        if (q) {
          const hay = `${ev.title} ${ev.venueName} ${ev.city} ${ev.primaryStation} ${ev.dateStr}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
    },

    _renderEventsViewHtml() {
      const evData = this.data.events || {};
      const venues = Array.isArray(evData.venues) ? evData.venues : [];
      const news = Array.isArray(evData.venueNews) ? evData.venueNews : [];
      const filtered = this._getFilteredEvents();

      const filters = [
        { id: 'all', label: `全部場次 (${evData.totalUpcoming || 0})` },
        { id: 'active', label: `🔴 今日／明日＆進散場中` },
        { id: 'mega', label: `🏟️ 萬人巨蛋級 (${evData.megaUpcomingCount || 0})` },
        { id: 'north', label: '北部（大／小巨蛋／青埔）' },
        { id: 'central', label: '中部（台中）' },
        { id: 'south', label: '南部（高雄世運／衛武營）' },
        { id: 'intl', label: '🌍 國際巨星／海外客熱潮' }
      ];

      return `
        <section class="sp-panel">
          <div class="sp-panel-head">
            <div>
              <h3 class="sp-panel-title">🏟️ 全台 12 大指標爆量場館實戰疏運矩陣（大巨蛋 × 高雄世運 × 小巨蛋 × 青埔 A19）</h3>
              <div class="sp-panel-sub">點擊任一場館卡片立即檢視瓶頸捷運／機捷站、塞車路段、在地繞道秘訣與排程活動</div>
            </div>
          </div>

          <div class="sp-card-grid">
            ${venues.map((v) => `
              <article class="sp-item-card ${v.surgeNow ? 'is-surge-now' : v.surgeTier === 'extreme' ? 'is-extreme' : v.surgeTier === 'high' ? 'is-high' : ''}">
                <div class="sp-card-top">
                  <div>
                    <div class="sp-card-title" tabindex="0" role="button" data-sp-action="open-venue" data-id="${escapeHtml(v.id)}">${escapeHtml(v.name)}</div>
                    <div class="sp-card-sub">${escapeHtml(v.city)} ‧ 容量 ${fmtNum(v.capacity)} 人</div>
                  </div>
                  <span class="sp-badge ${v.surgeNow ? 'is-rose' : v.surgeTier === 'extreme' ? 'is-amber' : 'is-cyan'}">
                    ${v.surgeNow ? '🔴 進散場進行中' : escapeHtml(v.surgeLabel)}
                  </span>
                </div>
                <div class="sp-card-sub">🚇 瓶頸站：<strong>${escapeHtml(v.primaryStation)}</strong></div>
                ${v.nextEvent ? `
                  <div class="sp-tip-box ${v.surgeNow ? 'is-warn' : ''}">
                    <strong>近期場次</strong>：${escapeHtml(v.nextEvent.dateStr.slice(5))} ${escapeHtml(v.nextEvent.title.slice(0, 36))}<br>
                    ${escapeHtml(v.nextEvent.phaseLabel)} ‧ 散場 ${escapeHtml(v.nextEvent.dispersalWindow)}
                  </div>
                ` : `<div class="sp-tip-box">${escapeHtml(v.bypassTip.slice(0, 74))}…</div>`}
                <div class="sp-card-actions">
                  <button type="button" class="sp-btn sp-btn-sm sp-btn-primary" data-sp-action="open-venue" data-id="${escapeHtml(v.id)}">🔎 疏運與繞道全攻略</button>
                  <button type="button" class="sp-btn sp-btn-sm" data-sp-action="open-cam" data-keywords="${escapeHtml((v.camKeywords || []).join(','))}">📹 周邊鏡頭</button>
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
                <button type="button" class="sp-pill ${this.eventFilter === f.id ? 'active' : ''}" data-sp-action="event-filter" data-val="${f.id}">${escapeHtml(f.label)}</button>
              `).join('')}
            </div>
            <div class="sp-search-wrap">
              <span class="sp-search-icon" aria-hidden="true">🔍</span>
              <input id="spEventSearchInput" type="search" class="sp-search-input" value="${escapeHtml(this.eventQuery)}" placeholder="搜尋藝人／場館／縣市（如 小巨蛋、田馥甄、衛武營）" aria-label="搜尋演唱會與大型場館活動" />
              <button type="button" class="sp-search-clear" data-sp-action="clear-event-search" aria-label="清除搜尋" ${this.eventQuery ? '' : 'hidden'}>×</button>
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
                <h3 class="sp-panel-title">🔥 臺北大巨蛋 × 高雄世運 × 桃園青埔 A19 焦點開唱與賽事快訊</h3>
                <div class="sp-panel-sub">搶先追蹤 2 萬～5.5 萬人超大型演唱會、棒球場賽事與國際天團來台檔期（直接牽動全台旅宿與雙鐵爆量）</div>
              </div>
            </div>
            <div class="sp-news-list">
              ${news.map((n) => `
                <a class="sp-news-item" href="${escapeHtml(safeExternalUrl(n.url))}" target="_blank" rel="noopener noreferrer">
                  <div class="sp-news-title">${n.isInternational ? '🌍 ' : '🏟️ '}${escapeHtml(n.title)}</div>
                  <div class="sp-news-meta">
                    <span class="sp-badge is-violet" style="padding:1px 7px;">${escapeHtml(n.venueName)}</span>
                    <span>${escapeHtml(n.source)}</span>
                    <span>‧ ${escapeHtml(String(n.publishedAt || '').slice(0, 10))}</span>
                  </div>
                </a>
              `).join('')}
            </div>
          </section>
        ` : ''}
      `;
    },

    _renderEventCardsHtml(list) {
      if (!list.length) {
        return `<div class="sp-empty-box">目前篩選條件下無排程場次，您可切換為「全部場次」或查看下方大巨蛋／高雄世運／青埔最新快訊。</div>`;
      }
      return `
        <div class="sp-card-grid is-two">
          ${list.map((ev) => `
            <article class="sp-item-card ${ev.surgeNow ? 'is-surge-now' : ev.estCrowd >= 10000 ? 'is-high' : ''}">
              <div class="sp-card-top">
                <div>
                  <div class="sp-card-title" tabindex="0" role="button" data-sp-action="open-event" data-id="${escapeHtml(ev.id)}">
                    ${escapeHtml(ev.title)}
                  </div>
                  <div class="sp-card-sub">📍 ${escapeHtml(ev.venueName)}（${escapeHtml(ev.city)}）‧ ${escapeHtml(ev.sourceLabel)}</div>
                </div>
                <span class="sp-badge ${ev.phase === 'dispersing' ? 'is-rose' : ev.surgeNow ? 'is-amber' : ev.phase === 'tomorrow' || ev.phase === 'today' ? 'is-cyan' : ''}">
                  ${escapeHtml(ev.phaseLabel)}
                </span>
              </div>

              <div class="sp-badge-row">
                <span class="sp-badge ${ev.estCrowd >= 10000 ? 'is-rose' : 'is-violet'}">👥 預估 ${fmtNum(ev.estCrowd)} 人</span>
                <span class="sp-badge is-cyan">${escapeHtml(ev.categoryLabel)}</span>
                <span class="sp-badge">📅 ${escapeHtml(ev.dateStr)} ${escapeHtml(ev.startTime)} 開演</span>
                <span class="sp-badge is-amber">🚨 散場尖峰 ${escapeHtml(ev.dispersalWindow)}</span>
              </div>

              <div class="sp-tip-box ${ev.surgeNow || ev.estCrowd >= 10000 ? 'is-warn' : ''}">
                <strong>🚇 影響車站</strong>：${escapeHtml(ev.primaryStation)}<br>
                <strong>💡 避塞繞道</strong>：${escapeHtml(ev.bypassTip)}
              </div>

              <div class="sp-card-actions">
                <button type="button" class="sp-btn sp-btn-sm sp-btn-primary" data-sp-action="open-event" data-id="${escapeHtml(ev.id)}">🔎 散場疏運全攻略</button>
                <button type="button" class="sp-btn sp-btn-sm" data-sp-action="open-cam" data-keywords="${escapeHtml((ev.camKeywords || []).join(','))}">📹 周邊即時鏡頭</button>
                <a class="sp-btn sp-btn-sm" href="${escapeHtml(safeExternalUrl(ev.url))}" target="_blank" rel="noopener noreferrer">🔗 官方原頁 ↗</a>
              </div>
            </article>
          `).join('')}
        </div>
      `;
    },

    // ------------------------------------------------------------------------
    // Leaflet 台灣即時戰術雷達地圖（主動呼叫 ensureLeafletLoaded + 免金鑰 OSM 圖磚）
    // ------------------------------------------------------------------------
    async _initOrRefreshMap() {
      const el = document.getElementById('spRadarMap');
      if (!el || this._mapInFlight) return;
      this._mapInFlight = true;
      try {
        const L = typeof window.ensureLeafletLoaded === 'function'
          ? await window.ensureLeafletLoaded()
          : window.L;
        if (!L || !this.mounted || this.subView !== 'overview') return;
        const freshEl = document.getElementById('spRadarMap');
        if (!freshEl) return;
        if (this._map) {
          this._destroyMap();
        }
        const map = L.map(freshEl, {
          center: [23.85, 121.05],
          zoom: 7,
          zoomControl: true,
          attributionControl: true
        });
        this._map = map;
        this._applyMapTiles();
        this._planeLayer = L.layerGroup().addTo(map);
        this._portLayer = L.layerGroup().addTo(map);
        this._venueLayer = L.layerGroup().addTo(map);
        this._updateMapMarkers();
        setTimeout(() => { try { map.invalidateSize(true); } catch (_) {} }, 200);
      } catch (err) {
        console.warn('[SkyPulse] Leaflet 地圖載入失敗:', err);
      } finally {
        this._mapInFlight = false;
      }
    },

    _applyMapTiles() {
      if (!this._map || typeof window.L === 'undefined') return;
      if (this._tileLayer) {
        try { this._map.removeLayer(this._tileLayer); } catch (_) {}
      }
      // 使用完全免費免金鑰之 OpenStreetMap 標準圖磚（搭配 CSS 深色模式自動轉為 Obsidian 戰術雷達底圖）
      this._tileLayer = window.L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 18,
        attribution: '&copy; OpenStreetMap contributors'
      }).addTo(this._map);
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
          if (!Number.isFinite(a.lat) || !Number.isFinite(a.lon)) continue;
          const icon = window.L.divIcon({
            className: 'sp-plane-marker',
            html: buildPlaneSvgHtml(a),
            iconSize: [28, 28],
            iconAnchor: [14, 14]
          });
          const mk = window.L.marker([a.lat, a.lon], { icon }).addTo(this._planeLayer);
          mk.on('click', () => this.openPlaneDetail(a.hex));
        }
      }

      if (showCruise) {
        const ports = Array.isArray(this.data.cruise?.ports) ? this.data.cruise.ports : [];
        for (const p of ports) {
          const icon = window.L.divIcon({
            className: 'sp-plane-marker',
            html: `<div class="sp-port-pin ${p.upcomingCount > 0 ? 'has-ship' : ''}">⚓ ${escapeHtml(p.name)}${p.upcomingCount > 0 ? ` (${p.upcomingCount})` : ''}</div>`,
            iconSize: [110, 24],
            iconAnchor: [55, 12]
          });
          const mk = window.L.marker([p.lat, p.lon], { icon }).addTo(this._portLayer);
          mk.on('click', () => this.openPortDetail(p.id));
        }
      }

      if (showEvents) {
        const venueShortMap = {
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
        const venues = Array.isArray(this.data.events?.venues) ? this.data.events.venues : [];
        for (const v of venues) {
          const shortTitle = venueShortMap[v.id] || v.name.replace(/（.*）/, '').slice(0, 7);
          const icon = window.L.divIcon({
            className: 'sp-plane-marker',
            html: `<div class="sp-venue-pin ${v.surgeNow ? 'is-surge' : ''}">🎤 ${escapeHtml(shortTitle)}${v.surgeNow ? ' 🔥' : ''}</div>`,
            iconSize: [110, 24],
            iconAnchor: [55, 12]
          });
          const mk = window.L.marker([v.lat, v.lon], { icon }).addTo(this._venueLayer);
          mk.on('click', () => this.openVenueDetail(v.id));
        }
      }
    },

    _destroyMap() {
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
    // 全物件詳情彈窗 (#spDetailModal)
    // ------------------------------------------------------------------------
    _ensureModalDom() {
      if (document.getElementById('spDetailModal')) return;
      const div = document.createElement('div');
      div.id = 'spDetailModal';
      div.className = 'sp-modal-overlay';
      div.setAttribute('role', 'dialog');
      div.setAttribute('aria-modal', 'true');
      div.setAttribute('aria-labelledby', 'spDetailTitle');
      div.innerHTML = `
        <div class="sp-modal-dialog">
          <div class="sp-modal-header">
            <div style="min-width:0;flex:1;">
              <div id="spDetailTitle" class="sp-modal-title">詳情</div>
              <div id="spDetailSub" class="sp-modal-sub"></div>
            </div>
            <button type="button" class="sp-modal-close" data-sp-action="close-modal" aria-label="關閉詳情">×</button>
          </div>
          <div id="spDetailBody" class="sp-modal-body"></div>
        </div>
      `;
      div.addEventListener('click', (e) => {
        if (e.target === div) { this.closeDetailModal(); return; }
        const actBtn = e.target.closest('[data-sp-action]');
        if (actBtn) this._handleAction(actBtn, e);
      });
      document.body.appendChild(div);
    },

    _openModal(title, sub, bodyHtml) {
      this._ensureModalDom();
      const overlay = document.getElementById('spDetailModal');
      const tEl = document.getElementById('spDetailTitle');
      const sEl = document.getElementById('spDetailSub');
      const bEl = document.getElementById('spDetailBody');
      if (!overlay || !tEl || !bEl) return;
      tEl.textContent = title;
      if (sEl) sEl.textContent = sub || '';
      bEl.innerHTML = `${bodyHtml}
        <div class="sp-modal-bottom-bar">
          <button type="button" class="sp-btn sp-btn-primary" data-sp-action="close-modal">✕ 關閉詳情</button>
        </div>
      `;
      bEl.scrollTop = 0;
      overlay.classList.add('active');
      document.body.classList.add('sp-modal-open');
    },

    closeDetailModal() {
      const overlay = document.getElementById('spDetailModal');
      if (overlay) overlay.classList.remove('active');
      document.body.classList.remove('sp-modal-open');
    },

    openPlaneDetail(hex) {
      const a = (this.data?.sky?.aircraft || []).find((x) => x.hex === hex);
      if (!a) return;
      const rt = a.routeMatched;
      const camKw = a.nearestAirport === 'TPE' ? '桃園,青埔,機場' : a.nearestAirport === 'TSA' ? '台北,大直,松山' : a.nearestAirport === 'KHH' ? '高雄,小港,愛河' : '台中,高美';
      this._openModal(
        `${a.flag} ${a.iataFlightNo} ‧ ${a.airline}`,
        `呼號 ${a.callsign}${a.registration ? ` ‧ 機身註冊 ${a.registration}` : ''} ‧ ICAO24 ${a.hex.toUpperCase()}`,
        `
          <div class="sp-badge-row">
            <span class="sp-badge is-cyan">${escapeHtml(a.phaseLabel)}</span>
            ${a.aircraftModel ? `<span class="sp-badge is-violet">🛩️ ${escapeHtml(a.aircraftModel)}</span>` : ''}
            ${a.isNearQingpu ? '<span class="sp-badge is-emerald">✨ 正位於桃園青埔觀機圈內</span>' : ''}
            ${a.isOverTaipei ? '<span class="sp-badge is-amber">🏙️ 正飛越台北市區上空</span>' : ''}
          </div>
          <div class="sp-detail-card">
            <div class="sp-detail-head">📡 即時 ADS-B 遙測飛航參數</div>
            <div class="sp-kv-list">
              <div><strong>目前座標</strong>：北緯 ${a.lat}°、東經 ${a.lon}°（距 ${escapeHtml(a.nearestAirportName)} 約 <strong>${a.distToAirportKm} km</strong>）</div>
              <div><strong>氣壓高度</strong>：${a.altFt !== null ? `${fmtNum(a.altFt)} 英尺（約 ${fmtNum(a.altM)} 公尺）` : '地面／低空'}</div>
              <div><strong>對地航速</strong>：${a.speedKmh !== null ? `${fmtNum(a.speedKmh)} km/h（${fmtNum(a.speedKt)} 節）` : '—'}</div>
              <div><strong>航向與爬升率</strong>：真航向 ${a.track}° ‧ 垂直速率 ${a.vRateFpm > 0 ? `+${a.vRateFpm}` : a.vRateFpm} ft/min${a.squawk ? ` ‧ 應答機 ${escapeHtml(a.squawk)}` : ''}</div>
            </div>
          </div>
          ${rt ? `
            <div class="sp-detail-card is-emerald">
              <div class="sp-detail-head">🛫 機場班表實時配對資訊</div>
              <div class="sp-kv-list">
                <div><strong>航線方向</strong>：${rt.dir === 'in' ? `${escapeHtml(rt.remoteName || rt.remoteIata)} ➔ ${escapeHtml(rt.twAirport)}` : `${escapeHtml(rt.twAirport)} ➔ ${escapeHtml(rt.remoteName || rt.remoteIata)}`}</div>
                <div><strong>航廈與登機門</strong>：${escapeHtml(rt.terminal || '—')}${rt.gate ? ` ‧ 登機門 ${escapeHtml(rt.gate)}` : ''}</div>
                <div><strong>表定／預估時間</strong>：${escapeHtml(rt.scheduledTime || '—')} ／ ${escapeHtml(rt.estimatedTime || '—')}（${escapeHtml(rt.statusText || '正常')}）</div>
              </div>
            </div>
          ` : ''}
          <div class="sp-card-actions">
            <button type="button" class="sp-btn sp-btn-primary" data-sp-action="map-focus" data-lat="${a.lat}" data-lon="${a.lon}" data-zoom="11" data-jump-map="1">🗺️ 在雷達地圖追蹤</button>
            <button type="button" class="sp-btn" data-sp-action="open-cam" data-keywords="${escapeHtml(camKw)}">📹 開啟 ${escapeHtml(a.nearestAirportName)} 周邊鏡頭</button>
            <a class="sp-btn" href="https://globe.adsbexchange.com/?icao=${encodeURIComponent(a.hex)}" target="_blank" rel="noopener noreferrer">🔗 ADS-B 完整軌跡 ↗</a>
          </div>
        `
      );
    },

    openCruiseDetail(cruiseId) {
      const c = (this.data?.cruise?.arrivals || []).find((x) => x.id === cruiseId);
      if (!c) return;
      this._openModal(
        `🚢 ${c.shipName}`,
        `${c.cruiseLine} ‧ ${c.portName} ${c.berth}碼頭 ‧ ${c.statusLabel}`,
        `
          <div class="sp-badge-row">
            <span class="sp-badge ${c.surgeLevel === 'extreme' ? 'is-rose' : 'is-emerald'}">${escapeHtml(c.surgeLabel)}</span>
            <span class="sp-badge is-cyan">${c.isTransitCall ? '🌍 掛靠港（整日岸上觀光團）' : '🏠 台灣母港（上下船車流爆量）'}</span>
            <span class="sp-badge">⚖️ ${fmtNum(c.tonnage)} 噸</span>
          </div>
          <div class="sp-detail-card">
            <div class="sp-detail-head">⚓ 臺灣港務公司官方靠泊時程</div>
            <div class="sp-kv-list">
              <div><strong>到港時間</strong>：${escapeHtml(c.arrivalDisplay)}</div>
              <div><strong>離港時間</strong>：${escapeHtml(c.departureDisplay)}</div>
              <div><strong>停靠碼頭</strong>：${escapeHtml(c.portName)} ${escapeHtml(c.berth)}</div>
              <div><strong>航程路線</strong>：${escapeHtml(c.prevPort || '—')} ➔ <strong>${escapeHtml(c.portName)}</strong> ➔ ${escapeHtml(c.nextPort || '—')}</div>
              <div><strong>主力客群結構</strong>：${escapeHtml(c.originHint)}</div>
            </div>
          </div>
          <div class="sp-detail-card is-warn">
            <div class="sp-detail-head">🚨 登岸外溢人潮與港區疏運預警</div>
            <div class="sp-kv-list">
              <div><strong>人潮研判</strong>：${escapeHtml(c.highlight)}</div>
              <div><strong>預計湧入熱點</strong>：${escapeHtml((c.spilloverSpots || []).join(' ‧ '))}</div>
              <div><strong>聯外交通提醒</strong>：${escapeHtml(c.transitNote)}</div>
            </div>
          </div>
          <div class="sp-card-actions">
            <button type="button" class="sp-btn sp-btn-primary" data-sp-action="open-cam" data-keywords="${escapeHtml((c.camKeywords || []).join(','))}">📹 開啟港口／景點即時影像</button>
            <button type="button" class="sp-btn sp-btn-emerald" data-sp-action="jump-foreign">🌍 切至「國際旅人」看外客動態</button>
            <a class="sp-btn" href="${escapeHtml(safeExternalUrl(c.officialUrl))}" target="_blank" rel="noopener noreferrer">🔗 港務公司官方頁面 ↗</a>
          </div>
        `
      );
    },

    openPortDetail(portId) {
      const p = (this.data?.cruise?.ports || []).find((x) => x.id === portId);
      if (!p) return;
      const ships = (this.data?.cruise?.arrivals || []).filter((c) => c.portId === portId);
      this._openModal(
        `⚓ ${p.name}（${p.city}）`,
        `${p.enName} ‧ ${p.berths}`,
        `
          <div class="sp-detail-card">
            <div class="sp-detail-head">🚌 港區交通與觀光外溢動線</div>
            <div class="sp-kv-list">
              <div><strong>旅客碼頭</strong>：${escapeHtml(p.berths)}</div>
              <div><strong>聯外交通</strong>：${escapeHtml(p.transitNote)}</div>
              <div><strong>郵輪客必訪外溢景點</strong>：${escapeHtml((p.spilloverSpots || []).join(' ‧ '))}</div>
            </div>
          </div>
          <div class="sp-detail-card is-emerald">
            <div class="sp-detail-head">🚢 近期官方預報靠泊船次（共 ${ships.length} 航次）</div>
            ${ships.length ? `
              <div class="sp-kv-list">
                ${ships.map((c) => `
                  <div>• <strong>${escapeHtml(c.shipName)}</strong>（${escapeHtml(c.mode)} ‧ 約 ${fmtNum(c.estPassengers)} 人）— ${escapeHtml(c.arrivalDate)} ${escapeHtml(c.arrivalTime)}~${escapeHtml(c.departureTime)} ${escapeHtml(c.berth)}碼頭</div>
                `).join('')}
              </div>
            ` : '<div class="sp-card-sub">臺灣港務公司近期暫無排定靠泊航班。</div>'}
          </div>
          <div class="sp-card-actions">
            <button type="button" class="sp-btn sp-btn-primary" data-sp-action="open-cam" data-keywords="${escapeHtml((p.camKeywords || []).join(','))}">📹 開啟港區周邊即時鏡頭</button>
            <a class="sp-btn" href="${escapeHtml(safeExternalUrl(p.officialUrl))}" target="_blank" rel="noopener noreferrer">🔗 臺灣港務公司港區頁 ↗</a>
          </div>
        `
      );
    },

    openEventDetail(eventId) {
      const ev = (this.data?.events?.events || []).find((x) => x.id === eventId);
      if (!ev) return;
      this._openModal(
        `🎤 ${ev.title}`,
        `${ev.venueName}（${ev.city}）‧ ${ev.dateStr} ${ev.startTime} 開演`,
        `
          <div class="sp-badge-row">
            <span class="sp-badge ${ev.phase === 'dispersing' ? 'is-rose' : ev.surgeNow ? 'is-amber' : 'is-cyan'}">${escapeHtml(ev.phaseLabel)}</span>
            <span class="sp-badge is-rose">👥 預估人潮 ${fmtNum(ev.estCrowd)} 人</span>
            <span class="sp-badge is-amber">🚨 散場爆量窗 ${escapeHtml(ev.dispersalWindow)}</span>
          </div>
          <div class="sp-detail-card is-warn">
            <div class="sp-detail-head">🚇 散場軌道瓶頸與塞車路段預警</div>
            <div class="sp-kv-list">
              <div><strong>主要瓶頸車站</strong>：${escapeHtml(ev.primaryStation)}</div>
              <div><strong>受影響大眾運輸</strong>：${escapeHtml((ev.affectedLines || []).join(' ‧ '))}</div>
              <div><strong>周邊易壅塞路段</strong>：${escapeHtml(ev.congestedRoads)}</div>
            </div>
          </div>
          <div class="sp-detail-card is-emerald">
            <div class="sp-detail-head">💡 在地內行避塞繞道秘訣</div>
            <div class="sp-kv-list"><div>${escapeHtml(ev.bypassTip)}</div></div>
          </div>
          <div class="sp-card-actions">
            <button type="button" class="sp-btn sp-btn-primary" data-sp-action="map-focus" data-lat="${ev.lat}" data-lon="${ev.lon}" data-zoom="13" data-jump-map="1">🗺️ 在雷達地圖檢視</button>
            <button type="button" class="sp-btn" data-sp-action="open-cam" data-keywords="${escapeHtml((ev.camKeywords || []).join(','))}">📹 開啟場館周邊鏡頭</button>
            <a class="sp-btn" href="${escapeHtml(safeExternalUrl(ev.url))}" target="_blank" rel="noopener noreferrer">🔗 前往官方節目頁面 ↗</a>
          </div>
        `
      );
    },

    openVenueDetail(venueId) {
      const v = (this.data?.events?.venues || []).find((x) => x.id === venueId);
      if (!v) return;
      const vEvents = (this.data?.events?.events || []).filter((e) => e.venueId === venueId).slice(0, 8);
      const vNews = (this.data?.events?.venueNews || []).filter((n) => n.venueId === venueId).slice(0, 5);
      this._openModal(
        `🏟️ ${v.name}`,
        `${v.enName} ‧ ${v.city} ‧ 滿場容量 ${fmtNum(v.capacity)} 人`,
        `
          <div class="sp-badge-row">
            <span class="sp-badge ${v.surgeNow ? 'is-rose' : 'is-amber'}">${v.surgeNow ? '🔴 目前有進散場人潮' : escapeHtml(v.surgeLabel)}</span>
            <span class="sp-badge is-cyan">🚇 ${escapeHtml(v.primaryStation)}</span>
          </div>
          <div class="sp-detail-card is-warn">
            <div class="sp-detail-head">🚧 散場塞車與軌道爆量分析</div>
            <div class="sp-kv-list">
              <div><strong>影響路線</strong>：${escapeHtml((v.affectedLines || []).join(' ‧ '))}</div>
              <div><strong>易塞道路</strong>：${escapeHtml(v.congestedRoads)}</div>
              <div><strong>在地避塞繞道</strong>：${escapeHtml(v.bypassTip)}</div>
            </div>
          </div>
          <div class="sp-detail-card is-emerald">
            <div class="sp-detail-head">📅 已排定近期場次（${vEvents.length} 場）</div>
            ${vEvents.length ? `
              <div class="sp-kv-list">
                ${vEvents.map((e) => `
                  <div>• <strong>${escapeHtml(e.dateStr)} ${escapeHtml(e.startTime)}</strong> — ${escapeHtml(e.title)}（散場 ${escapeHtml(e.dispersalWindow)} ‧ ${escapeHtml(e.phaseLabel)}）</div>
                `).join('')}
              </div>
            ` : '<div class="sp-card-sub">目前官方藝文檔期清單暫無近 45 日排程，請參考下方最新媒體開唱快訊。</div>'}
          </div>
          ${vNews.length ? `
            <div class="sp-detail-card">
              <div class="sp-detail-head">📰 該場館最新演唱會與賽事快訊</div>
              <div class="sp-kv-list">
                ${vNews.map((n) => `<div>• <a href="${escapeHtml(safeExternalUrl(n.url))}" target="_blank" rel="noopener noreferrer" style="color:var(--sp-cyan);text-decoration:none;">${escapeHtml(n.title)} ↗</a></div>`).join('')}
              </div>
            </div>
          ` : ''}
          <div class="sp-card-actions">
            <button type="button" class="sp-btn sp-btn-primary" data-sp-action="open-cam" data-keywords="${escapeHtml((v.camKeywords || []).join(','))}">📹 開啟周邊即時鏡頭</button>
            <a class="sp-btn" href="${escapeHtml(safeExternalUrl(v.officialUrl))}" target="_blank" rel="noopener noreferrer">🔗 場館官方網站 ↗</a>
          </div>
        `
      );
    },

    // ------------------------------------------------------------------------
    // 與主站即時鏡頭、地圖聚焦、國際旅人跨模組聯動
    // ------------------------------------------------------------------------
    _openNearbyCameraByKeywords(keywordsCsv) {
      const kws = String(keywordsCsv || '').split(',').map((s) => s.trim()).filter(Boolean);
      const app = window.monitorApp;
      if (!app) return;
      this.closeDetailModal();

      // 從主站 400+ 即時監視器中尋找最貼近該機場／港口／場館之台灣實況鏡頭
      const allCams = [];
      try {
        if (typeof app.getAllUniqueCameras === 'function') {
          allCams.push(...app.getAllUniqueCameras());
        } else if (window.CAMERAS_DATA && window.CAMERAS_DATA.cameras && typeof window.CAMERAS_DATA.cameras === 'object') {
          Object.values(window.CAMERAS_DATA.cameras).forEach((arr) => {
            if (Array.isArray(arr)) allCams.push(...arr);
          });
        }
      } catch (_) {}

      let matched = null;
      for (const kw of kws) {
        matched = allCams.find((c) => c && `${c.name || ''} ${c.location || ''} ${(c.tags || []).join(' ')}`.includes(kw));
        if (matched) break;
      }

      if (matched && typeof app.openModal === 'function') {
        app.openModal(matched);
        return;
      }
      // 找不到單一鏡頭時切換至對應台灣縣市生活圈瀏覽所有實況
      const targetCenter = kws.some((k) => /桃園|青埔|機場/.test(k)) ? 'qingpu'
        : kws.some((k) => /高雄|小港|左營|愛河|鳳山/.test(k)) ? 'tw_kaohsiung'
          : kws.some((k) => /台中|高美/.test(k)) ? 'tw_taichung'
            : kws.some((k) => /基隆|九份/.test(k)) ? 'tw_newtaipei'
              : kws.some((k) => /花蓮/.test(k)) ? 'tw_hualien'
                : 'tw_taipei';
      if (typeof app.exitSkyPulseView === 'function') app.exitSkyPulseView();
      if (typeof app.switchCenter === 'function') app.switchCenter(targetCenter);
    },

    _handleAction(el, e) {
      const act = el.getAttribute('data-sp-action');
      if (!act) return;
      if (act === 'close-modal') { this.closeDetailModal(); return; }
      if (act === 'refresh') { this.loadData(true); return; }
      if (act === 'toggle-autotrack') {
        this.autoTrack = !this.autoTrack;
        if (this.autoTrack) this._startAutoPoll(); else this._stopAutoPoll();
        this.render();
        return;
      }
      if (act === 'jump-foreign') {
        this.closeDetailModal();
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
        this.closeDetailModal();
        if (jumpMap && this.subView !== 'overview') {
          this.subView = 'overview';
          this.render();
          setTimeout(() => {
            if (this._map && Number.isFinite(lat) && Number.isFinite(lon)) {
              this._map.flyTo([lat, lon], zoom, { duration: 0.7 });
            }
          }, 260);
        } else if (this._map && Number.isFinite(lat) && Number.isFinite(lon)) {
          this._map.flyTo([lat, lon], zoom, { duration: 0.7 });
        }
        return;
      }
      if (act === 'sky-filter') {
        this.skyFilter = el.getAttribute('data-val') || 'all';
        this.render();
        return;
      }
      if (act === 'clear-sky-search') {
        this.skyQuery = '';
        this.render();
        return;
      }
      if (act === 'cruise-port') {
        this.cruisePortFilter = el.getAttribute('data-val') || 'all';
        this.render();
        return;
      }
      if (act === 'event-filter') {
        this.eventFilter = el.getAttribute('data-val') || 'all';
        this.render();
        return;
      }
      if (act === 'clear-event-search') {
        this.eventQuery = '';
        this.render();
        return;
      }
      if (act === 'open-plane') { this.openPlaneDetail(el.getAttribute('data-id')); return; }
      if (act === 'open-cruise') { this.openCruiseDetail(el.getAttribute('data-id')); return; }
      if (act === 'open-port') { this.openPortDetail(el.getAttribute('data-id')); return; }
      if (act === 'open-event') { this.openEventDetail(el.getAttribute('data-id')); return; }
      if (act === 'open-venue') { this.openVenueDetail(el.getAttribute('data-id')); return; }
      if (act === 'open-cam') { this._openNearbyCameraByKeywords(el.getAttribute('data-keywords')); return; }
      if (act === 'open-alert') {
        const type = el.getAttribute('data-type');
        const id = el.getAttribute('data-id');
        if (type === 'event') this.openEventDetail(id);
        else if (type === 'cruise') this.openCruiseDetail(id);
        else if (type === 'aircraft') this.openPlaneDetail(id);
        return;
      }
    },

    _bindDelegatedEvents(sec) {
      if (this._delegated) return;
      this._delegated = true;
      sec.addEventListener('click', (e) => {
        const el = e.target.closest('[data-sp-action]');
        if (el) this._handleAction(el, e);
      });
      sec.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          const el = e.target.closest('[data-sp-action][role="button"]');
          if (el) {
            e.preventDefault();
            this._handleAction(el, e);
          }
        }
      });
      sec.addEventListener('input', (e) => {
        if (e.target && e.target.id === 'spSkySearchInput') {
          this.skyQuery = e.target.value || '';
          const clr = sec.querySelector('[data-sp-action="clear-sky-search"]');
          if (clr) clr.hidden = !this.skyQuery;
          const wrap = document.getElementById('spSkyListWrap');
          if (wrap) wrap.innerHTML = this._renderSkyCardsHtml();
        } else if (e.target && e.target.id === 'spEventSearchInput') {
          this.eventQuery = e.target.value || '';
          const clr = sec.querySelector('[data-sp-action="clear-event-search"]');
          if (clr) clr.hidden = !this.eventQuery;
          const wrap = document.getElementById('spEventListWrap');
          if (wrap) wrap.innerHTML = this._renderEventCardsHtml(this._getFilteredEvents());
        }
      });
    },

    _bindGlobalKeydown() {
      if (this._keydownBound) return;
      this._keydownBound = true;
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          const ov = document.getElementById('spDetailModal');
          if (ov && ov.classList.contains('active')) {
            e.stopImmediatePropagation();
            this.closeDetailModal();
          }
        }
      });
    },

    _observeThemeChanges() {
      if (this._themeObserver || typeof MutationObserver === 'undefined') return;
      this._themeObserver = new MutationObserver(() => {
        if (this.mounted && this._map) {
          this._applyMapTiles();
        }
      });
      this._themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }
  };

  window.SkyPulseApp = SkyPulseController;
  if (window._pendingSkyPulseMount) {
    window._pendingSkyPulseMount = false;
    SkyPulseController.mount(window._pendingSkyPulseSub || 'overview');
  }
})();
