#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AQI Vibe — 国内历史空气质量科学口径全量回填脚本（HJ 663-2013 + HJ 633-2012 + US EPA 2024）

解决 2014–2025 历史归档中混用 1 小时 O3 峰值、缺少有效小时门槛与 0 值拉低均值的问题：
1. 统一使用 scripts/aqi_standards.py 的 HJ 663-2013 日度聚合标准：
   - PM2.5 / PM10 / NO2 / SO2 / CO：有效正值小时 >= 20h 算术均值；
   - O3：当日 08:00-23:00 日最大 8 小时滑动平均 (MDA8)，有效窗口 >= 14h，严格剔除 00:00-07:00 前日结转。
2. 支持两种极速数据源模式：
   - 本地网盘包模式（推荐，12 年全量 < 15 秒）：
     python scripts/backfill_quotsoft_scientific.py --raw-dir D:/path/to/quotsoft_csvs
   - 在线断点续传模式（可按年份分批跑，支持自动跳过已完成年份）：
     python scripts/backfill_quotsoft_scientific.py --years 2025 2024 --workers 4
3. 回填完成后自动重算 public/data/history/cn-*.json、data/processed/quotsoft_yearly/quotsoft_YYYY.json
   与双份 history_summary.json / history_index.json；附带 --upload-r2 可直接同步至 Cloudflare R2。
"""

import argparse
import datetime
import glob
import http.client
import json
import os
import re
import sys
import threading
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from aqi_standards import (
    REPO_ROOT,
    compute_year_trend_item,
    parse_quotsoft_daily_csv,
)
from sync_daily_quotsoft import load_cities_registry

if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')

HISTORY_DIR = os.path.join(REPO_ROOT, 'public', 'data', 'history')
YEARLY_DIR = os.path.join(REPO_ROOT, 'data', 'processed', 'quotsoft_yearly')
SUMMARY_FILE = os.path.join(REPO_ROOT, 'data', 'processed', 'history_summary.json')
PUBLIC_SUMMARY_FILE = os.path.join(REPO_ROOT, 'public', 'data', 'history_summary.json')
INDEX_FILE = os.path.join(REPO_ROOT, 'data', 'processed', 'history_index.json')

_thread_local = threading.local()


def _get_conn():
    conn = getattr(_thread_local, 'conn', None)
    if conn is None:
        conn = http.client.HTTPSConnection('quotsoft.net', timeout=15)
        _thread_local.conn = conn
    return conn


def _reset_conn():
    conn = getattr(_thread_local, 'conn', None)
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass
        _thread_local.conn = None


def fetch_quotsoft_day_keepalive(d_str, retries=3):
    path = f'/air/data/china_cities_{d_str}.csv'
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Connection': 'keep-alive',
    }
    for attempt in range(retries):
        try:
            conn = _get_conn()
            conn.request('GET', path, headers=headers)
            resp = conn.getresponse()
            body = resp.read()
            if resp.status == 200:
                text = body.decode('utf-8-sig', errors='ignore')
                return parse_quotsoft_daily_csv(text)
            if resp.status == 404:
                return None
            _reset_conn()
        except Exception:
            _reset_conn()
        if attempt < retries - 1:
            time.sleep(1.0 * (attempt + 1))
    return None


def iter_dates_for_year(year):
    today = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).date()
    start = datetime.date(2014, 5, 13) if year == 2014 else datetime.date(year, 1, 1)
    end = min(datetime.date(year, 12, 31), today - datetime.timedelta(days=1))
    cur = start
    out = []
    while cur <= end:
        out.append(cur.strftime('%Y%m%d'))
        cur += datetime.timedelta(days=1)
    return out


def process_raw_dir(raw_dir, target_years=None):
    """递归扫描本地解压的 QuotSoft china_cities_YYYYMMDD.csv 目录并按年聚合。"""
    pattern = os.path.join(raw_dir, '**', 'china_cities_*.csv')
    files = sorted(glob.glob(pattern, recursive=True))
    if not files:
        raise RuntimeError(f'在 {raw_dir} 下未找到任何 china_cities_YYYYMMDD.csv 文件')

    year_filter = set(target_years) if target_years else None
    yearly_data = defaultdict(lambda: defaultdict(dict))  # year -> city_zh -> {iso: rec}
    processed = 0
    for fpath in files:
        m = re.search(r'china_cities_(\d{8})\.csv$', os.path.basename(fpath))
        if not m:
            continue
        d_str = m.group(1)
        yr = int(d_str[:4])
        if year_filter and yr not in year_filter:
            continue
        date_iso = f'{d_str[:4]}-{d_str[4:6]}-{d_str[6:8]}'
        with open(fpath, 'r', encoding='utf-8-sig', errors='ignore') as f:
            day_map = parse_quotsoft_daily_csv(f.read())
        for cname, rec in day_map.items():
            yearly_data[yr][cname][date_iso] = rec
        processed += 1
        if processed % 200 == 0:
            print(f'    已解析本地 CSV: {processed}/{len(files)} 天...')

    print(f'[✓] 本地 CSV 解析完成：共 {processed} 天，覆盖年份 {sorted(yearly_data.keys())}')
    return yearly_data


def fetch_year_online(year, workers=4):
    dates = iter_dates_for_year(year)
    print(f'[*] 在线拉取 {year} 年 QuotSoft 原始逐小时数据（共 {len(dates)} 天，workers={workers}）...')
    t0 = time.time()
    city_days = defaultdict(dict)  # city_zh -> {iso: rec}
    ok = 0
    done = 0

    def _job(d_str):
        return d_str, fetch_quotsoft_day_keepalive(d_str)

    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(_job, d) for d in dates]
        for fut in as_completed(futs):
            d_str, day_map = fut.result()
            done += 1
            if day_map:
                ok += 1
                date_iso = f'{d_str[:4]}-{d_str[4:6]}-{d_str[6:8]}'
                for cname, rec in day_map.items():
                    city_days[cname][date_iso] = rec
            if done % 50 == 0 or done == len(dates):
                print(f'    [{year}] {done}/{len(dates)} (ok={ok}, {time.time() - t0:.1f}s)')

    return city_days


def apply_yearly_backfill(yearly_data, upload_r2=False, workers=12):
    """将按年重算的科学口径数据写回本地 quotsoft_yearly、public/data/history/cn-*.json 与 summary。"""
    city_by_zh = load_cities_registry()
    os.makedirs(YEARLY_DIR, exist_ok=True)

    # 1. 保存按年缓存 quotsoft_YYYY.json
    for yr, city_days in sorted(yearly_data.items()):
        out_path = os.path.join(YEARLY_DIR, f'quotsoft_{yr}.json')
        with open(out_path, 'w', encoding='utf-8') as f:
            json.dump(city_days, f, ensure_ascii=False, separators=(',', ':'))
        print(f'[+] 已更新 {out_path} ({len(city_days)} 城)')

    # 2. 按城市汇总回填日期
    per_city_updates = defaultdict(dict)  # cid -> {iso: rec}
    touched_years_by_city = defaultdict(set)
    for yr, city_days in yearly_data.items():
        for cname, days_dict in city_days.items():
            meta = city_by_zh.get(cname)
            if not meta:
                continue
            cid = meta['id']
            for date_iso, rec in days_dict.items():
                per_city_updates[cid][date_iso] = rec
                touched_years_by_city[cid].add(yr)

    # 3. 合并写入 public/data/history/cn-*.json
    updated_cids = []
    for cid, new_days in sorted(per_city_updates.items()):
        hist_path = os.path.join(HISTORY_DIR, f'{cid}.json')
        if not os.path.exists(hist_path):
            continue
        with open(hist_path, 'r', encoding='utf-8') as f:
            cobj = json.load(f)
        daily = cobj.get('daily', {})
        # 对于被回填年份内的已重算日期，直接用科学口径覆盖（并移除该年内因有效小时不足被剔除的残缺日）
        for yr in touched_years_by_city[cid]:
            prefix = f'{yr}-'
            for old_d in list(daily.keys()):
                if old_d.startswith(prefix) and old_d not in new_days:
                    # 仅在当年回填覆盖 >= 250 天（完整年）时清理残缺日，避免部分回填误删
                    yr_count = sum(1 for d in new_days if d.startswith(prefix))
                    if yr_count >= 250:
                        del daily[old_d]
        daily.update(new_days)
        cobj['daily'] = dict(sorted(daily.items()))
        cobj['years'] = sorted({int(d[:4]) for d in cobj['daily'].keys() if len(d) >= 4})
        with open(hist_path, 'w', encoding='utf-8') as f:
            json.dump(cobj, f, ensure_ascii=False, separators=(',', ':'))
        updated_cids.append(cid)

    print(f'[✓] 已用科学口径回填 {len(updated_cids)} 座国内城市本地档案！')

    # 4. 全量重建 history_summary.json & history_index.json
    rebuild_all_summaries()

    # 5. 可选：直接上传变更档案至 Cloudflare R2
    if upload_r2:
        from r2_client import R2Client
        r2 = R2Client.from_env()
        upload_keys = [(os.path.join(HISTORY_DIR, f'{cid}.json'), f'history/{cid}.json') for cid in updated_cids]
        upload_keys.append((PUBLIC_SUMMARY_FILE, 'history_summary.json'))
        if os.path.exists(INDEX_FILE):
            upload_keys.append((INDEX_FILE, 'history_index.json'))
        print(f'[*] 正在并发上传 {len(upload_keys)} 个文件至 R2...')

        def _put(item):
            lp, rk = item
            with open(lp, 'rb') as fp:
                r2.put_bytes(rk, fp.read())
            return rk

        with ThreadPoolExecutor(max_workers=workers) as ex:
            for fut in as_completed([ex.submit(_put, it) for it in upload_keys]):
                fut.result()
        print('[✓] R2 科学口径历史回填上传完成！')


def rebuild_all_summaries():
    """用统一科学标准（HJ 633-2012 ceil + US EPA 2024 离散区间）全量重建双份 history_summary.json。"""
    with open(SUMMARY_FILE, 'r', encoding='utf-8') as f:
        existing_summary = json.load(f)

    new_summary = {}
    total_city_years = 0
    for cid in sorted(existing_summary.keys()):
        hist_file = os.path.join(HISTORY_DIR, f'{cid}.json')
        if not os.path.exists(hist_file):
            new_summary[cid] = existing_summary[cid]
            continue
        with open(hist_file, 'r', encoding='utf-8') as hf:
            hdata = json.load(hf)
        daily_map = hdata.get('daily', {})
        years = sorted({int(d[:4]) for d in daily_map.keys() if len(d) >= 4 and d[:4].isdigit()})
        trends = []
        for y in years:
            item = compute_year_trend_item(y, daily_map)
            if item:
                trends.append(item)
                total_city_years += 1
        if trends:
            new_summary[cid] = trends

    for target in (SUMMARY_FILE, PUBLIC_SUMMARY_FILE):
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, 'w', encoding='utf-8') as f:
            json.dump(new_summary, f, ensure_ascii=False, separators=(',', ':'))

    print(f'[✓] 已用统一科学口径重建 history_summary.json（{len(new_summary)} 城，{total_city_years} 城·年）')


def fetch_year_to_r2_cache(year, workers=4, force=False):
    """拉取单年 QuotSoft 原始逐小时数据并按 HJ 663-2013 科学口径缓存至 R2 backfill_cache/quotsoft_{year}.json。"""
    from r2_client import R2Client
    r2 = R2Client.from_env()
    cache_key = f'backfill_cache/quotsoft_{year}.json'
    if not force:
        existing = r2.get_json(cache_key)
        if isinstance(existing, dict) and len(existing) >= 150:
            print(f'[✓] R2 缓存 {cache_key} 已存在（{len(existing)} 城），跳过重复拉取（如需重拉请加 --force）。')
            return
    city_days = fetch_year_online(year, workers=workers)
    if len(city_days) < 100:
        raise RuntimeError(f'{year} 年有效解析城市过少（{len(city_days)} 城），中止写入缓存以避免残缺覆盖！')
    nbytes = r2.put_json(cache_key, city_days)
    print(f'[✓] 已写入 R2 缓存 {cache_key}（{len(city_days)} 城，{nbytes / 1024:.0f} KB）')


def merge_r2_cache_and_publish(years, workers=16, rebuild_global_summary=True):
    """从 R2 读取 backfill_cache/quotsoft_{year}.json，一次性合并写入 history/cn-*.json 并全量重算 history_summary.json。"""
    from r2_client import R2Client
    r2 = R2Client.from_env()
    city_by_zh = load_cities_registry()

    yearly_data = {}
    for yr in sorted(years):
        cache_key = f'backfill_cache/quotsoft_{yr}.json'
        data = r2.get_json(cache_key)
        if not isinstance(data, dict) or len(data) < 100:
            raise RuntimeError(f'缺失或异常的 R2 年份缓存 {cache_key}，中止合并发布！')
        yearly_data[yr] = data
        print(f'[+] 已载入 {cache_key} ({len(data)} 城)')

    per_city_updates = defaultdict(dict)
    touched_years_by_city = defaultdict(set)
    for yr, city_days in yearly_data.items():
        for cname, days_dict in city_days.items():
            meta = city_by_zh.get(cname)
            if not meta:
                continue
            cid = meta['id']
            for date_iso, rec in days_dict.items():
                per_city_updates[cid][date_iso] = rec
                touched_years_by_city[cid].add(yr)

    # 1. 并发合并更新所有国内城市 history/cn-*.json（每城仅读写 1 次）
    updated_daily_maps = {}
    failed = []

    def _update_cn_city(cid, new_days):
        key = f'history/{cid}.json'
        cobj = r2.get_json(key)
        if not cobj:
            print(f'[WARN] R2 缺失 {key}，跳过。')
            return None
        daily = cobj.get('daily') or {}
        for yr in touched_years_by_city[cid]:
            prefix = f'{yr}-'
            yr_count = sum(1 for d in new_days if d.startswith(prefix))
            min_full = 180 if yr == 2014 else 250
            if yr_count >= min_full:
                for old_d in list(daily.keys()):
                    if old_d.startswith(prefix) and old_d not in new_days:
                        del daily[old_d]
        daily.update(new_days)
        sorted_daily = dict(sorted(daily.items()))
        years_list = sorted({int(d[:4]) for d in sorted_daily.keys() if len(d) >= 4 and d[:4].isdigit()})
        cobj['daily'] = sorted_daily
        cobj['years'] = years_list
        r2.put_json(key, cobj)
        return cid, sorted_daily, years_list

    print(f'[*] 正在并发更新 {len(per_city_updates)} 座国内城市 R2 档案 (workers={workers})...')
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(_update_cn_city, cid, nd): cid for cid, nd in per_city_updates.items()}
        for fut in as_completed(futs):
            cid = futs[fut]
            try:
                res = fut.result()
                if res:
                    updated_daily_maps[res[0]] = (res[1], res[2])
            except Exception as err:
                failed.append((cid, str(err)))
                print(f'[!] 更新 R2 history/{cid}.json 失败: {err}')

    if failed:
        raise RuntimeError(f'{len(failed)} 座国内城市回填失败，中止写入汇总以保证状态一致！')

    # 2. 读取 R2 现有 summary & index 并做安全存量校验
    summary = r2.get_json('history_summary.json')
    index = r2.get_json('history_index.json')
    if not isinstance(summary, dict) or len(summary) < 500:
        raise RuntimeError('R2 history_summary.json 缺失或异常过小，中止写入！')
    if not isinstance(index, dict) or len(index) < 500:
        raise RuntimeError('R2 history_index.json 缺失或异常过小，中止写入！')

    # 3. 用最新科学口径（HJ 633-2012 ceil + US EPA 2024 离散断点）重算所有国内城市全年份汇总
    for cid, (daily_map, years_list) in updated_daily_maps.items():
        trends = []
        for yr in years_list:
            item = compute_year_trend_item(yr, daily_map)
            if item:
                trends.append(item)
        if trends:
            summary[cid] = trends
        if cid in index:
            index[cid]['daysCount'] = len(daily_map)
            index[cid]['years'] = years_list

    # 4. 顺带用新科学标准重算全部海外城市年度汇总（只读 R2，不改其原始日度档案）
    if rebuild_global_summary:
        other_cids = [cid for cid in summary.keys() if cid not in updated_daily_maps]
        print(f'[*] 正在用最新科学标准同步重算其余 {len(other_cids)} 座城市年度汇总 (workers={workers})...')

        def _recompute_other(cid):
            cobj = r2.get_json(f'history/{cid}.json')
            if not cobj or not isinstance(cobj.get('daily'), dict):
                return cid, None
            daily_map = cobj['daily']
            yrs = sorted({int(d[:4]) for d in daily_map.keys() if len(d) >= 4 and d[:4].isdigit()})
            trends = [it for it in (compute_year_trend_item(y, daily_map) for y in yrs) if it]
            return cid, trends if trends else None

        with ThreadPoolExecutor(max_workers=workers) as ex:
            for fut in as_completed([ex.submit(_recompute_other, c) for c in other_cids]):
                cid, trends = fut.result()
                if trends:
                    summary[cid] = trends

    s_bytes = r2.put_json('history_summary.json', summary)
    i_bytes = r2.put_json('history_index.json', index)
    print(
        f'[✓] 全量科学口径合并发布完成！更新 {len(updated_daily_maps)} 座国内城，'
        f'history_summary.json ({s_bytes / 1024:.0f} KB, {len(summary)} 城) 与 '
        f'history_index.json ({i_bytes / 1024:.0f} KB) 已生效！'
    )


def main():
    parser = argparse.ArgumentParser(description='AQI Vibe 国内历史数据科学口径回填 (HJ 663-2013 O3 MDA8)')
    parser.add_argument('--raw-dir', type=str, help='本地解压的 QuotSoft CSV 根目录（推荐，秒级完成）')
    parser.add_argument('--years', type=int, nargs='+', help='指定回填年份列表（如 2025 2024）')
    parser.add_argument('--workers', type=int, default=4, help='在线拉取并发数（默认 4，避免触发 QuotSoft 限流）')
    parser.add_argument('--rebuild-summary-only', action='store_true', help='仅用最新科学标准重建 history_summary.json')
    parser.add_argument('--upload-r2', action='store_true', help='回填后自动上传至 Cloudflare R2')
    parser.add_argument('--fetch-cache-r2', action='store_true', help='拉取 --years 中的单年数据并缓存至 R2 backfill_cache/')
    parser.add_argument('--merge-cache-r2', action='store_true', help='从 R2 backfill_cache/ 合并全部 --years 并发布')
    parser.add_argument('--force', action='store_true', help='强制覆盖已存在的 R2 年份缓存')
    args = parser.parse_args()

    if args.rebuild_summary_only:
        rebuild_all_summaries()
        return

    if args.years:
        for yr in args.years:
            if yr < 2014 or yr > datetime.datetime.now().year:
                raise ValueError(f'Invalid backfill year: {yr}')

    if args.fetch_cache_r2:
        if not args.years or len(args.years) != 1:
            raise ValueError('--fetch-cache-r2 需要通过 --years 指定单个年份')
        fetch_year_to_r2_cache(args.years[0], workers=args.workers, force=args.force)
        return

    if args.merge_cache_r2:
        target_years = args.years or list(range(2014, 2026))
        merge_r2_cache_and_publish(target_years, workers=max(12, args.workers * 3))
        return

    if args.raw_dir:
        yearly_data = process_raw_dir(args.raw_dir, args.years)
    else:
        years = args.years or list(range(2025, 2013, -1))
        yearly_data = {}
        for yr in years:
            yearly_data[yr] = fetch_year_online(yr, workers=args.workers)

    # 若本地无 public/data/history 归档且启用 --upload-r2（例如 GitHub Actions 环境），直接针对 R2 桶执行增量科学口径覆盖
    has_local_archive = os.path.exists(os.path.join(HISTORY_DIR, 'cn-beijing.json'))
    if args.upload_r2 and not has_local_archive:
        apply_yearly_backfill_r2_direct(yearly_data, workers=max(8, args.workers * 2))
    else:
        apply_yearly_backfill(yearly_data, upload_r2=args.upload_r2)


def apply_yearly_backfill_r2_direct(yearly_data, workers=12):
    """无本地历史归档时（如 GitHub Actions），直接读写 Cloudflare R2 完成指定年份的科学口径回填。"""
    from r2_client import R2Client
    r2 = R2Client.from_env()
    city_by_zh = load_cities_registry()

    per_city_updates = defaultdict(dict)
    touched_years_by_city = defaultdict(set)
    for yr, city_days in yearly_data.items():
        for cname, days_dict in city_days.items():
            meta = city_by_zh.get(cname)
            if not meta:
                continue
            cid = meta['id']
            for date_iso, rec in days_dict.items():
                per_city_updates[cid][date_iso] = rec
                touched_years_by_city[cid].add(yr)

    updated_daily_maps = {}
    failed = []

    def _update_city_r2(cid, new_days):
        key = f'history/{cid}.json'
        cobj = r2.get_json(key)
        if not cobj:
            return None
        daily = cobj.get('daily') or {}
        for yr in touched_years_by_city[cid]:
            prefix = f'{yr}-'
            yr_count = sum(1 for d in new_days if d.startswith(prefix))
            if yr_count >= 250:
                for old_d in list(daily.keys()):
                    if old_d.startswith(prefix) and old_d not in new_days:
                        del daily[old_d]
        daily.update(new_days)
        sorted_daily = dict(sorted(daily.items()))
        years_list = sorted({int(d[:4]) for d in sorted_daily.keys() if len(d) >= 4})
        cobj['daily'] = sorted_daily
        cobj['years'] = years_list
        r2.put_json(key, cobj)
        return cid, sorted_daily, years_list, touched_years_by_city[cid]

    print(f'[*] R2 直写模式：并发回填 {len(per_city_updates)} 座城市档案 (workers={workers})...')
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(_update_city_r2, cid, nd): cid for cid, nd in per_city_updates.items()}
        for fut in as_completed(futs):
            cid = futs[fut]
            try:
                res = fut.result()
                if res:
                    updated_daily_maps[res[0]] = (res[1], res[2], res[3])
            except Exception as err:
                failed.append((cid, str(err)))
                print(f'[!] R2 回填 {cid} 失败: {err}')

    if failed:
        raise RuntimeError(f'{len(failed)} 座城市 R2 回填失败，中止写入汇总以保证一致性')

    summary = r2.get_json('history_summary.json')
    index = r2.get_json('history_index.json')
    if not isinstance(summary, dict) or len(summary) < 500:
        raise RuntimeError('R2 history_summary.json 缺失或异常过小，中止写入！')
    if not isinstance(index, dict) or len(index) < 500:
        raise RuntimeError('R2 history_index.json 缺失或异常过小，中止写入！')

    for cid, (daily_map, years_list, touched_years) in updated_daily_maps.items():
        if cid not in summary:
            summary[cid] = []
        for yr in sorted(touched_years):
            item = compute_year_trend_item(yr, daily_map)
            if not item:
                continue
            summary[cid] = [r for r in summary[cid] if r.get('year') != yr]
            summary[cid].append(item)
            summary[cid].sort(key=lambda x: x['year'])
        if cid in index:
            index[cid]['daysCount'] = len(daily_map)
            index[cid]['years'] = years_list

    r2.put_json('history_summary.json', summary)
    r2.put_json('history_index.json', index)
    print(f'[✓] R2 直写科学口径回填完成：{len(updated_daily_maps)} 座城市及汇总表已更新！')


if __name__ == '__main__':
    main()
