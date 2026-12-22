// 等壓線 / 等溫線(設計log「等值線」):模式預報的海平面氣壓 msl、2 m 溫度 t2,在瀏覽器畫等值線(marching squares)
// 不用新資料:讀模式預報圖層的檔。模式跟模式預報選的(那個模式沒有這個變數 → ECMWF IFS);
// 時間同風場動畫(followTarget):模式預報開著跟它的時刻,否則跟時間軸,兩個預報時刻之間線性內插。
// 用整個模式範圍的格點(不跟 IFS 放大的 0.1° 分塊),拖動地圖不必重算;3 km 這種細格點先平滑,線才不會鋸齒。
// 線是向量(GeoJSON),MapLibre 自己投影到麥卡托,沒有圖片貼圖的偏移問題。
import { addMin, fmtTW } from '../time.js';
import { fmtEcInit, MODELS } from './ecmwf.js';
import { followTarget } from './wind.js';

const KINDS = {
  isobar: { v: 'msl', name: '等壓線', unit: 'hPa', step: 4, bold: 20, color: '#ffffff', dash: null },
  isotherm: { v: 't2', name: '等溫線', unit: '°C', step: 2, bold: 10, color: '#ffb74d', dash: null },
};
const SMOOTH_DX = 0.2;       // 格距比這小(3 km)就先平滑
const EMPTY = { type: 'FeatureCollection', features: [] };
const SLICES_MAX = 6;

export class ContourLayer {
  visible = false;
  shown = null;              // { key, model, init, hours, exact }
  slices = new Map();

  constructor(map, ecmwf, kind) {
    this.map = map;
    this.ec = ecmwf;
    this.kind = kind;
    this.key = kind;
    this.K = KINDS[kind];
    this.step = this.K.step;
  }

  get model() { return MODELS[this.ec.model]?.vars.includes(this.K.v) ? this.ec.model : 'ecmwf'; }
  get index() { return this.ec.idx(this.model); }

  addTo(beforeId) {
    const m = this.map, id = `ct-${this.kind}`, K = this.K;
    m.addSource(id, { type: 'geojson', data: EMPTY });
    const width = (k) => ['case', ['get', 'bold'], 2.4 * k, 1.3 * k];
    m.addLayer({                                   // 深色外框:疊在色階、風場粒子上也看得清楚
      id: `${id}-casing`, type: 'line', source: id, layout: { visibility: 'none', 'line-join': 'round' },
      paint: { 'line-color': 'rgba(0,0,0,0.55)', 'line-width': width(2.2) },
    }, beforeId);
    m.addLayer({
      id, type: 'line', source: id, layout: { visibility: 'none', 'line-join': 'round' },
      paint: { 'line-color': K.color, 'line-width': width(1) },
    }, beforeId);
    m.addLayer({
      id: `${id}-label`, type: 'symbol', source: id,
      layout: {
        visibility: 'none', 'symbol-placement': 'line', 'symbol-spacing': 260, 'text-field': ['get', 'label'],
        'text-font': ['Noto Sans Regular'], 'text-size': 11, 'text-keep-upright': true, 'text-max-angle': 35,
      },
      paint: { 'text-color': K.color, 'text-halo-color': 'rgba(0,0,0,0.9)', 'text-halo-width': 1.6 },
    }, beforeId);
  }

  setVisible(v) {
    this.visible = v;
    for (const id of [`ct-${this.kind}-casing`, `ct-${this.kind}`, `ct-${this.kind}-label`]) this.map.setLayoutProperty(id, 'visibility', v ? 'visible' : 'none');
    if (!v) { this.shown = null; this.map.getSource(`ct-${this.kind}`).setData(EMPTY); }
  }

  setStep(s) { this.step = s; this.shown = null; }

  slice(m, init, k, view) {
    const key = `${m}/${init}/${k}`;
    if (!this.slices.has(key)) {
      const p = this.ec.slice(init, this.K.v, k, m, view).then((f) => (view.grid.dx < SMOOTH_DX ? smooth(smooth(f, view.grid), view.grid) : f));
      p.catch(() => this.slices.delete(key));
      this.slices.set(key, p);
      while (this.slices.size > SLICES_MAX) this.slices.delete(this.slices.keys().next().value);
    }
    return this.slices.get(key);
  }

  async update(T) {
    if (!this.visible) return;
    const m = this.model, t = followTarget(this.ec, m, T);
    if (!t) { this.shown = null; this.map.getSource(`ct-${this.kind}`).setData(EMPTY); return; }
    const key = `${m}|${t.init}|${t.hours}|${this.step}`;
    if (this.shown?.key === key) return;
    this.wanted = key;
    const view = this.ec.view(m, t.init, 'all'), steps = this.ec.stepsOf(m, t.init);
    let k1 = steps.findIndex((s) => s >= t.hours);
    if (k1 < 0) k1 = steps.length - 1;
    const k0 = steps[k1] === t.hours ? k1 : Math.max(k1 - 1, 0);
    const w = k0 === k1 ? 0 : (t.hours - steps[k0]) / (steps[k1] - steps[k0]);
    const [a, b] = await Promise.all([this.slice(m, t.init, k0, view), this.slice(m, t.init, k1, view)]);
    if (this.wanted !== key) return;
    const f = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) f[i] = a[i] * (1 - w) + b[i] * w;
    this.map.getSource(`ct-${this.kind}`).setData(this.geojson(f, view.grid));
    this.shown = { key, model: m, init: t.init, hours: t.hours, exact: w === 0 };
  }

  geojson(f, g) {
    let lo = Infinity, hi = -Infinity;
    for (const x of f) if (!Number.isNaN(x)) { if (x < lo) lo = x; if (x > hi) hi = x; }
    if (lo > hi) return EMPTY;
    const features = [];
    for (let L = Math.ceil(lo / this.step) * this.step; L <= hi; L += this.step) {
      const bold = L % this.K.bold === 0;
      for (const line of contour(f, g, L)) {
        if (line.length < 3) continue;
        features.push({ type: 'Feature', properties: { label: `${L}`, bold }, geometry: { type: 'LineString', coordinates: line } });
      }
    }
    return { type: 'FeatureCollection', features };
  }

  timeLabel() {
    if (!this.shown) return null;
    const { init, hours, exact } = this.shown, h = Math.round(hours * 10) / 10;
    return { text: `${fmtTW(addMin(init, Math.round(hours * 60)))}（${fmtEcInit(init)} +${h}h${exact ? '' : ' 內插'}）` };
  }

  valueAt() { return null; }       // 數值看模式預報圖層的讀值

  legend() {
    const K = this.K, name = MODELS[this.model]?.name ?? '';
    return `<div class="legend-title">${K.name}（${name}）</div>
      <div class="ct-legend"><i style="border-color:${K.color}"></i>每 ${this.step} ${K.unit}，粗線每 ${K.bold} ${K.unit}</div>`;
  }
}

/** 3×3 平均(NaN 不算進去) */
function smooth(f, g) {
  const { nx, ny } = g, out = new Float32Array(f.length);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let s = 0, n = 0;
      for (let dj = -1; dj <= 1; dj++) {
        const jj = j + dj;
        if (jj < 0 || jj >= ny) continue;
        for (let di = -1; di <= 1; di++) {
          const ii = i + di;
          if (ii < 0 || ii >= nx) continue;
          const v = f[jj * nx + ii];
          if (!Number.isNaN(v)) { s += v; n++; }
        }
      }
      out[j * nx + i] = Number.isNaN(f[j * nx + i]) || !n ? NaN : s / n;
    }
  }
  return out;
}

// 每格四角 a(西南)b(東南)c(東北)d(西北) 高於等值 → 1、2、4、8;值 = 線段連哪兩邊(S 南、E 東、N 北、W 西)
// 5、10 是鞍點:看格中心決定怎麼連
const CASES = { 1: ['WS'], 2: ['SE'], 3: ['WE'], 4: ['EN'], 6: ['SN'], 7: ['WN'], 8: ['WN'], 9: ['SN'], 11: ['EN'], 12: ['WE'], 13: ['SE'], 14: ['WS'] };

/** 等值 L 的線 → [[ [lon, lat], … ], …](資料第 0 列在南;相鄰格共用邊上的點,接成長線) */
export function contour(f, g, L) {
  const { nx, ny } = g, pts = new Map(), segs = [];
  const v = (i, j) => f[j * nx + i];
  const point = (key, i0, j0, i1, j1) => {     // 邊 (i0,j0)–(i1,j1) 上值為 L 的點
    if (!pts.has(key)) {
      const a = v(i0, j0), b = v(i1, j1), t = (L - a) / (b - a);
      pts.set(key, [+(g.lon0 + (i0 + (i1 - i0) * t) * g.dx).toFixed(4), +(g.lat0 + (j0 + (j1 - j0) * t) * g.dy).toFixed(4)]);
    }
    return key;
  };
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = v(i, j), b = v(i + 1, j), c = v(i + 1, j + 1), d = v(i, j + 1);
      if (Number.isNaN(a) || Number.isNaN(b) || Number.isNaN(c) || Number.isNaN(d)) continue;
      const idx = (a >= L) | ((b >= L) << 1) | ((c >= L) << 2) | ((d >= L) << 3);
      if (idx === 0 || idx === 15) continue;
      let pairs = CASES[idx];
      if (!pairs) {                                // 鞍點
        const up = (a + b + c + d) / 4 >= L;
        pairs = idx === 5 ? (up ? ['SE', 'WN'] : ['WS', 'EN']) : (up ? ['WS', 'EN'] : ['SE', 'WN']);
      }
      const edge = {
        S: () => point(`h${i}_${j}`, i, j, i + 1, j),
        N: () => point(`h${i}_${j + 1}`, i, j + 1, i + 1, j + 1),
        W: () => point(`v${i}_${j}`, i, j, i, j + 1),
        E: () => point(`v${i + 1}_${j}`, i + 1, j, i + 1, j + 1),
      };
      for (const p of pairs) segs.push([edge[p[0]](), edge[p[1]]()]);
    }
  }
  // 接線:每個點最多連兩段
  const adj = new Map();
  segs.forEach(([p, q], s) => {
    for (const k of [p, q]) { if (!adj.has(k)) adj.set(k, []); adj.get(k).push(s); }
  });
  const used = new Uint8Array(segs.length), lines = [];
  const walk = (start, from) => {
    const out = [];
    let k = start;
    for (;;) {
      const s = adj.get(k).find((x) => !used[x]);
      if (s === undefined) break;
      used[s] = 1;
      k = segs[s][0] === k ? segs[s][1] : segs[s][0];
      out.push(k);
      if (k === from) break;                       // 繞回起點(封閉線)
    }
    return out;
  };
  for (let s = 0; s < segs.length; s++) {
    if (used[s]) continue;
    used[s] = 1;
    const [p, q] = segs[s];
    const fwd = walk(q, p), back = walk(p, q);
    lines.push([...back.reverse(), p, q, ...fwd].map((k) => pts.get(k)));
  }
  return lines;
}
