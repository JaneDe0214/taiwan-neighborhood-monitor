'use strict';

/**
 * 台灣天空飛機 × 國際郵輪靠港 × 演唱會散場爆量預警 — 快照同步腳本
 * 用法：node scripts/sync-sky-pulse.js [--force]
 */

const fs = require('fs');
const { buildSkyPulseSnapshot, SNAPSHOT_FILE } = require('./sky-pulse-engine');

async function main() {
  const t0 = Date.now();
  console.log('[海空與散場雷達同步] 啟動即時抓取（ADSB.lol 飛機雷達 × 臺灣港務公司郵輪船期 × 小巨蛋／文化部／大巨蛋散場預警）...');
  const snap = await buildSkyPulseSnapshot({ saveSnapshot: true });
  const stat = fs.existsSync(SNAPSHOT_FILE) ? fs.statSync(SNAPSHOT_FILE) : null;
  const kb = stat ? (stat.size / 1024).toFixed(1) : '0.0';
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

  console.log(`[海空與散場雷達同步] 飛機來源：${(snap.sky.sourcesTried || []).join(' | ')}`);
  console.log(`[海空與散場雷達同步] 郵輪來源：${(snap.cruise.sourcesTried || []).join(' | ')}`);
  console.log(`[海空與散場雷達同步] 活動來源：${(snap.events.sourcesTried || []).join(' | ')}`);
  console.log(
    `[海空與散場雷達同步] 完成！已原子寫入 data/sky-pulse.json（${kb} KB，台灣空域航機:${snap.sky.totalInTaiwanFir} 架［青埔低空:${snap.sky.nearQingpuCount}、機場航線配對:${snap.sky.matchedRoutesCount}］、郵輪靠港:${snap.cruise.upcomingCount} 航次／預估 ${snap.cruise.totalEstPassengers} 人、大型場館活動:${snap.events.totalUpcoming} 場＋焦點快訊:${(snap.events.venueNews || []).length} 則、即時戰情警報:${(snap.alerts || []).length} 則，耗時 ${elapsed} 秒）。`
  );
}

main().catch((err) => {
  console.error('[海空與散場雷達同步] 失敗：', err);
  process.exit(1);
});
