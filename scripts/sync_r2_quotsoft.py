#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AQI Vibe - 国内历史空气质量数据 Cloudflare R2 每日增量同步引擎（零 Git Commit）

直接从 Cloudflare R2 读写 history/cn-*.json、history_summary.json 与 history_index.json，
复用 sync_daily_quotsoft.py 的 QuotSoft 解析与 HJ 633-2012 / US EPA 2024 年度聚合逻辑。
"""

import argparse
import datetime
import os
import re
import sys
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed

MIN_EXISTING_ARCHIVE_CITIES = 500
SYNC_STATE_KEY = 'sync_state.json'

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from r2_client import R2Client
from sync_daily_quotsoft import (
    compute_year_trend_item,
    fetch_date_csv,
    load_cities_registry,
)

if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')


def check_missing_recent_dates_r2(r2, lookback_days=3):
    cst_tz = datetime.timezone(datetime.timedelta(hours=8))
    today = datetime.datetime.now(cst_tz).date()
    bj = r2.get_json('history/cn-beijing.json')
    if not bj:
        raise RuntimeError('R2 中未找到基准档案 history/cn-beijing.json，请先执行一次全量初始化上传！')
    existing_dates = set(bj.get('daily', {}).keys())

    # Prefer atomic checkpoint written only after all cities + summary + index succeed
    state = r2.get_json(SYNC_STATE_KEY)
    completed_dates = (
        set(state.get('completedDates', []))
        if isinstance(state, dict) and isinstance(state.get('completedDates'), list)
        else None
    )

    missing = []
    for i in range(1, lookback_days + 1):
        target_d = today - datetime.timedelta(days=i)
        iso = target_d.strftime('%Y-%m-%d')
        is_recorded = (iso in completed_dates) if completed_dates is not None else (iso in existing_dates)
        if not is_recorded:
            missing.append(target_d.strftime('%Y%m%d'))
    return sorted(missing)


def sync_dates_to_r2(r2, dates_to_sync, workers=12):
    if not dates_to_sync:
        print('[*] 没有需要同步的日期。')
        return False

    city_by_zh = load_cities_registry()
    print(f'[*] 载入 {len(city_by_zh)} 个国内官方城市映射，准备同步 {len(dates_to_sync)} 天: {dates_to_sync}')

    # 1. 拉取所有缺失日期的 QuotSoft 日度宽表，按城市聚合待写入的新记录
    pending_by_cid = defaultdict(dict)  # cid -> { date_iso: metrics }
    for d_str in sorted(dates_to_sync):
        date_iso = f'{d_str[:4]}-{d_str[4:6]}-{d_str[6:8]}'
        print(f'[*] 正在拉取 QuotSoft {date_iso} ({d_str})...')
        day_data = fetch_date_csv(d_str)
        if not day_data:
            print(f'[!] {date_iso} 上游尚未就绪或有效小时不足，跳过。')
            continue
        matched = 0
        for cname, metrics in day_data.items():
            meta = city_by_zh.get(cname)
            if meta:
                pending_by_cid[meta['id']][date_iso] = metrics
                matched += 1
        print(f'[+] 解析 {date_iso} 成功，匹配 {matched} 座国内城市。')

    if not pending_by_cid:
        print('[*] 上游无新数据可写入。')
        return False

    # 2. 并发从 R2 读取受影响城市档案 -> 增量合并 -> 写回 R2
    updated_daily_maps = {}  # cid -> (daily_map, years_list, touched_years_set)
    failed = []

    def _update_city(cid, new_days):
        key = f'history/{cid}.json'
        cobj = r2.get_json(key)
        if not cobj:
            print(f'[WARN] R2 中缺失城市档案 {key}，跳过增量合并。')
            return None
        daily = cobj.get('daily')
        if not isinstance(daily, dict):
            daily = {}
            cobj['daily'] = daily
        touched_years = set()
        changed = False
        for date_iso, metrics in new_days.items():
            if daily.get(date_iso) != metrics:
                daily[date_iso] = metrics
                changed = True
            touched_years.add(int(date_iso[:4]))
        if not changed:
            return None
        years_list = sorted(set(cobj.get('years', [])) | touched_years)
        cobj['years'] = years_list
        r2.put_json(key, cobj)
        return cid, daily, years_list, touched_years

    print(f'[*] 正在并发更新 {len(pending_by_cid)} 座城市档案至 R2 (workers={workers})...')
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(_update_city, cid, nd): cid for cid, nd in pending_by_cid.items()}
        for fut in as_completed(futs):
            cid = futs[fut]
            try:
                res = fut.result()
                if res:
                    updated_daily_maps[res[0]] = (res[1], res[2], res[3])
            except Exception as err:
                failed.append((cid, str(err)))
                print(f'[!] 更新 R2 history/{cid}.json 失败: {err}')

    if failed:
        print(f'[!] 共有 {len(failed)} 座城市更新失败，中止汇总覆盖以防状态不一致。')
        sys.exit(1)

    if not updated_daily_maps:
        print('[*] 所有目标城市数据均已是最新，无需写入汇总。')
        return False

    # 3. 从 R2 读取 history_summary.json & history_index.json，重算受影响年份并写回 R2
    print(f'[*] 正在重算 {len(updated_daily_maps)} 座城市的年度汇总并写回 R2...')
    summary = r2.get_json('history_summary.json')
    index = r2.get_json('history_index.json')
    if not isinstance(summary, dict) or len(summary) < MIN_EXISTING_ARCHIVE_CITIES:
        raise RuntimeError(
            f'R2 history_summary.json 缺失或异常过小（{len(summary) if isinstance(summary, dict) else 0} 城），'
            '中止写入以防全量覆盖损毁！'
        )
    if not isinstance(index, dict) or len(index) < MIN_EXISTING_ARCHIVE_CITIES:
        raise RuntimeError(
            f'R2 history_index.json 缺失或异常过小（{len(index) if isinstance(index, dict) else 0} 城），'
            '中止写入以防全量覆盖损毁！'
        )

    for cid, (daily_map, years_list, touched_years) in updated_daily_maps.items():
        if cid not in summary:
            summary[cid] = []
        for target_year in sorted(touched_years):
            trend_item = compute_year_trend_item(target_year, daily_map)
            if not trend_item:
                continue
            found = False
            for idx, row in enumerate(summary[cid]):
                if row['year'] == target_year:
                    if row.get('daysCount', 0) > trend_item['daysCount']:
                        print(f'[WARN] {cid} {target_year} 天数异常回退，跳过覆盖。')
                    else:
                        summary[cid][idx] = trend_item
                    found = True
                    break
            if not found:
                summary[cid].append(trend_item)
                summary[cid].sort(key=lambda x: x['year'])

        if cid in index:
            index[cid]['daysCount'] = len(daily_map)
            index[cid]['years'] = years_list

    s_bytes = r2.put_json('history_summary.json', summary)
    i_bytes = r2.put_json('history_index.json', index)

    # 4. 全部城市 + 汇总 + 索引写入成功后，落盘原子完成检查点（仅保留最近 90 天记录）
    synced_iso_dates = sorted({f'{d[:4]}-{d[4:6]}-{d[6:8]}' for d in dates_to_sync if any(f'{d[:4]}-{d[4:6]}-{d[6:8]}' in dm for dm, _, _ in updated_daily_maps.values())})
    if synced_iso_dates:
        prev_state = r2.get_json(SYNC_STATE_KEY)
        prev_dates = (
            prev_state.get('completedDates', [])
            if isinstance(prev_state, dict) and isinstance(prev_state.get('completedDates'), list)
            else []
        )
        merged_completed = sorted(set(prev_dates) | set(synced_iso_dates))[-90:]
        r2.put_json(SYNC_STATE_KEY, {
            'updatedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
            'completedDates': merged_completed,
        })

    print(
        f'[✓] 已完成 R2 同步：{len(updated_daily_maps)} 座城市更新，'
        f'history_summary.json ({s_bytes / 1024:.0f} KB) 与 history_index.json ({i_bytes / 1024:.0f} KB) 已生效！'
    )
    return True


def main():
    parser = argparse.ArgumentParser(description='AQI Vibe - 国内历史数据 R2 每日增量同步引擎')
    parser.add_argument('--date', type=str, help='指定同步日期 (YYYYMMDD)')
    parser.add_argument('--days', type=int, default=3, help='向前自愈检查天数 (默认 3 天)')
    parser.add_argument('--workers', type=int, default=12, help='R2 并发读写线程数')
    args = parser.parse_args()

    if args.date:
        if not re.fullmatch(r'\d{8}', args.date):
            raise ValueError(f'Invalid --date format (expected YYYYMMDD): {args.date!r}')
        datetime.datetime.strptime(args.date, '%Y%m%d')
    if args.days < 1 or args.days > 365:
        raise ValueError(f'Invalid --days range (expected 1..365): {args.days}')
    if args.workers < 1 or args.workers > 32:
        raise ValueError(f'Invalid --workers range (expected 1..32): {args.workers}')

    print('=' * 65)
    print('  AQI Vibe · 国内历史数据 Cloudflare R2 增量同步引擎 (零 Git Commit)')
    print('=' * 65)

    r2 = R2Client.from_env()
    if args.date:
        dates_to_sync = [args.date]
    else:
        print(f'[*] 正在探测 R2 桶 "{r2.bucket}" 过去 {args.days} 天缺失日期...')
        dates_to_sync = check_missing_recent_dates_r2(r2, args.days)
        if not dates_to_sync:
            print('[✓] 检查完毕：R2 历史档案已是最新，无需更新！')
            return
        print(f'[!] 发现 R2 缺失日期: {dates_to_sync}')

    updated = sync_dates_to_r2(r2, dates_to_sync, workers=args.workers)
    if updated:
        print('\n[SUCCESS] R2 增量同步完成（零 Git Commit，Cloudflare 边缘缓存将在 1 小时内自动刷新）！')
    else:
        print('\n[*] 本次运行未发生数据变更。')


if __name__ == '__main__':
    main()
