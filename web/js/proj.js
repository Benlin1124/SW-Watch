// 地圖投影(全站統一):底圖是 Web Mercator。資料格點有兩種:
//   經緯度等距(雷達、降雨雷達、ECMWF 等模式;氣象署原始格式,查值、測站卡、預報都直接用經緯度算格子)
//   麥卡托等距(衛星,grid.proj = 'merc';pipeline 就存成這樣)
// MapLibre image source 用四角定位,圖內是「在麥卡托上線性內插」→ 經緯度等距的格點直接貼,中間緯度會偏北
// (雷達 18–29°N 在台灣約 12 公里)。所以所有貼成圖片的圖層,畫圖前一律經過這裡換成麥卡托等距的列。
export const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
export const latOf = (y) => (Math.atan(Math.exp(y)) * 360) / Math.PI - 90;

/** 格點外框的南北緣(WGS84):有 corners(TWD67 已轉好)用四角,否則由 lat0 / dy 推 */
export function bounds(g) {
  if (g.south != null && g.north != null) return { south: g.south, north: g.north };
  if (g.corners) {
    const [tl, tr, br, bl] = g.corners;
    return { south: (bl[1] + br[1]) / 2, north: (tl[1] + tr[1]) / 2 };
  }
  return { south: g.lat0 - g.dy / 2, north: g.lat0 + g.dy * (g.ny - 0.5) };
}

/** 畫成麥卡托圖時,圖的第 j 列(由上往下)取資料第幾列(資料第 0 列在南)→ Int32Array(圖高)。
 *  經緯度格點:圖高取到最南邊(麥卡托拉伸最小處)每一列資料至少一列像素,不會漏列;每列取最近的資料列。 */
export function mercRows(g) {
  const ny = g.ny;
  if (g.proj === 'merc') return Int32Array.from({ length: ny }, (_, j) => ny - 1 - j);
  const { south: S, north: N } = bounds(g), yS = mercY(S), yN = mercY(N);
  const H = Math.ceil((ny * (yN - yS) * Math.cos((S * Math.PI) / 180)) / (((N - S) * Math.PI) / 180));
  const rows = new Int32Array(H);
  for (let j = 0; j < H; j++) {
    const lat = latOf(yN - ((j + 0.5) / H) * (yN - yS));
    rows[j] = Math.min(ny - 1, Math.max(0, Math.floor(((lat - S) / (N - S)) * ny)));
  }
  return rows;
}
