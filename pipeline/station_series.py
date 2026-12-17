"""測站時間序列:一站一個資料夾、一個月一個 CSV。
  data/stations/series/stations.csv          測站基本資料
  data/stations/series/{站號}/{YYYYMM}.csv   每 10 分鐘一列(time = 快照時間,UTC)
從快照(data/stations/{stamp}.json)寫入,所以也能用 --rebuild 從所有快照重建。"""
import argparse
import csv
import gzip
import json
import os
import shutil
from datetime import datetime, timezone

from . import config
from .common import log

SERIES_DIR = config.DATA_DIR / "stations" / "series"
LAST_PATH = SERIES_DIR / "_last.json"          # 各站最後寫入時間,避免每次去讀 1000 多個檔尾
INFO_FIELDS = ["id", "name", "lon", "lat", "alt", "county", "town", "type"]
SKIP = set(INFO_FIELDS) | {"gust_at", "gust_day", "gust_t", "wx10"}           # 其餘欄位都進 CSV;obs 改名 wx_obs(氣象要素的觀測時間)
# gust_at、gust_day、gust_t、wx10 只給 station_agg / station_recent 用;CSV 欄位在月初建檔時就固定,中途加欄會錯位


def _fmt(v):
    return "" if v is None else (f"{v:g}" if isinstance(v, float) else str(v))


def _load_last():
    try:
        return json.loads(LAST_PATH.read_text(encoding="utf-8")) if LAST_PATH.exists() else {}
    except (ValueError, OSError):
        log.warning("station series:_last.json 壞了(例如硬碟滿時寫一半),從各站 CSV 檔尾重建")
        return _last_from_csv()


def _last_from_csv():
    """各站最後寫入時間 = 該站最新月份 CSV 最後一列的時間。"""
    last = {}
    for d in SERIES_DIR.iterdir() if SERIES_DIR.exists() else ():
        files = sorted(d.glob("[0-9]*.csv*"), key=lambda p: p.name.split(".")[0]) if d.is_dir() else []
        if not files:
            continue
        p = files[-1]
        raw = gzip.decompress(p.read_bytes()) if p.suffix == ".gz" else p.read_bytes()
        for line in reversed(raw.decode("utf-8", "replace").splitlines()):
            t = line.split(",", 1)[0]
            if len(t) == 12 and t.isdigit():
                last[d.name] = t
                break
    return last


def _replace(path, write):
    """先寫暫存檔再換名:寫到一半(硬碟滿、斷電)不會留下壞檔。"""
    tmp = path.with_name(path.name + ".tmp")
    write(tmp)
    os.replace(tmp, path)


def _save_last(last):
    _replace(LAST_PATH, lambda p: p.write_text(json.dumps(last), encoding="utf-8"))


def _ends_with_newline(path):
    with open(path, "rb") as f:
        f.seek(0, 2)
        if f.tell() == 0:
            return True
        f.seek(-1, 2)
        return f.read(1) == b"\n"


def _update_info(fields, rows):
    """stations.csv:新站加入、既有站資料以最新為準。"""
    path = SERIES_DIR / "stations.csv"
    info = {}
    if path.exists():
        with open(path, encoding="utf-8-sig", newline="") as f:
            info = {r["id"]: r for r in csv.DictReader(f)}
    for row in rows:
        rec = dict(zip(fields, row))
        info[rec["id"]] = {k: _fmt(rec.get(k)) for k in INFO_FIELDS}
    path.parent.mkdir(parents=True, exist_ok=True)

    def write(p):
        with open(p, "w", encoding="utf-8-sig", newline="") as f:   # utf-8-sig:Excel 開中文不亂碼
            w = csv.DictWriter(f, INFO_FIELDS)
            w.writeheader()
            w.writerows(sorted(info.values(), key=lambda r: r["id"]))
    _replace(path, write)


def append(snapshot, last=None, save_last=True):
    """把一個快照({time, fields, rows})寫進各站 CSV;同一站同一時間不重複寫。"""
    stamp, fields, rows = snapshot["time"], snapshot["fields"], snapshot["rows"]
    cols = [f for f in fields if f not in SKIP]
    header = ["time"] + ["wx_obs" if c == "obs" else c for c in cols]
    last = _load_last() if last is None else last
    month = stamp[:6]
    n = 0
    for row in rows:
        rec = dict(zip(fields, row))
        sid = rec["id"]
        if last.get(sid, "") >= stamp:
            continue
        path = SERIES_DIR / sid / f"{month}.csv"
        new = not path.exists()
        path.parent.mkdir(parents=True, exist_ok=True)
        broken = not new and not _ends_with_newline(path)    # 上次寫到一半:先換行,不和新的一列黏在一起
        with open(path, "a", encoding="utf-8", newline="") as f:
            if broken:
                f.write("\n")
            w = csv.writer(f)
            if new:
                w.writerow(header)
            w.writerow([stamp] + [_fmt(rec[c]) for c in cols])
        last[sid] = stamp
        n += 1
    _update_info(fields, rows)
    if save_last:
        _save_last(last)
    log.info("station series %s:寫入 %d 站", stamp, n)
    return last


def catch_up(upto):
    """補寫中斷期間的快照(時間在各站最後寫入之後、upto 之前;快照還在的才補得回來),回傳 last。"""
    last = _load_last()
    done = max(last.values(), default="")
    snaps = sorted(p for p in (config.DATA_DIR / "stations").glob("[0-9]*.json") if done < p.stem < upto) if done else []
    for p in snaps:
        try:
            last = append(json.loads(p.read_text(encoding="utf-8")), last, save_last=False)
        except (ValueError, OSError) as e:
            log.warning("station series 補寫 %s 失敗:%s", p.name, e)
    if snaps:
        _save_last(last)
        log.info("station series 補寫 %d 個快照(%s ~ %s)", len(snaps), snaps[0].stem, snaps[-1].stem)
    return last


def compress_old_months():
    """當月以前的 CSV 壓成 .csv.gz(由每日 cleanup 呼叫)。"""
    this_month = datetime.now(timezone.utc).strftime("%Y%m")
    for p in SERIES_DIR.glob("*/*.csv"):
        if p.stem < this_month:
            with open(p, "rb") as src, gzip.open(p.with_suffix(".csv.gz"), "wb") as dst:
                shutil.copyfileobj(src, dst)
            p.unlink()


def rebuild():
    """清空 series 後,依時間順序把所有快照重新寫入。"""
    if SERIES_DIR.exists():
        shutil.rmtree(SERIES_DIR)
    last = {}
    snaps = sorted((config.DATA_DIR / "stations").glob("[0-9]*.json"))
    for i, p in enumerate(snaps):
        last = append(json.loads(p.read_text(encoding="utf-8")), last,
                      save_last=(i == len(snaps) - 1))
    compress_old_months()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--rebuild", action="store_true", help="從所有快照重建 series")
    if ap.parse_args().rebuild:
        import logging
        logging.basicConfig(level=logging.INFO)
        rebuild()
