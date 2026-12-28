#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AQI Vibe — Python 端单一事实源标准模块 (SSOT)

直接读取 shared/aqi-standards.json，与 TypeScript 端 lib/aqi-calculator.ts 保持 100% 数学等价：
1) 中国国标 HJ 633-2012 日评断点 + §4.1 进位取整数 (math.ceil)；
2) 美国环保署 US EPA 2024 (40 CFR Part 58 App. G) 官方截断 + 离散区间下界 + 四舍五入；
3) 国标 HJ 663-2013 日度聚合有效性规范：
   - PM2.5 / PM10 / NO2 / SO2 / CO：当日有效正值小时数 >= 20h 算术平均；
   - O3：严格提取当日 08:00-23:00 的日最大 8 小时滑动平均 (MDA8，优先 O3_8h_24h -> O3_8h -> 小时 O3 8h 滑动计算)，
     剔除 00:00-07:00 的前日结转污染，有效窗口/小时 >= 14h，绝不将 1h 峰值混入日评 O3。
"""

import csv
import io
import json
import math
import os
from collections import defaultdict

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STANDARDS_PATH = os.path.join(REPO_ROOT, 'shared', 'aqi-standards.json')

with open(STANDARDS_PATH, 'r', encoding='utf-8') as _sf:
    STANDARDS = json.load(_sf)

CN_DAILY_BP = STANDARDS['cn_daily']
CN_IAQI = CN_DAILY_BP['iaqi']

US_2024_BP = STANDARDS['us_2024']
US_AQI = US_2024_BP['aqi']

# HJ 663-2013 日评有效性门槛
MIN_VALID_HOURS_24H = 20
MIN_VALID_HOURS_O3 = 14


def calc_cn_iaqi(val, bp_conc, bp_iaqi=CN_IAQI):
    """中国国标 HJ 633-2012 §4.1：线性插值后进位取整数 (ceil)。"""
    if val is None or val <= 0:
        return 0
    max_idx = min(len(bp_conc), len(bp_iaqi)) - 1
    if val >= bp_conc[max_idx]:
        return bp_iaqi[max_idx]
    for i in range(max_idx):
        c_lo, c_hi = bp_conc[i], bp_conc[i + 1]
        if c_lo <= val <= c_hi:
            i_lo, i_hi = bp_iaqi[i], bp_iaqi[i + 1]
            raw = ((i_hi - i_lo) / (c_hi - c_lo)) * (val - c_lo) + i_lo
            return max(1, int(math.ceil(raw - 1e-9)))
    return 0


def calc_us_iaqi(pollutant, val, bp_conc, bp_aqi=US_AQI):
    """美国环保署 US EPA 2024：官方截断 + 离散区间下界 + 四舍五入。"""
    if val is None or val <= 0:
        return 0
    step = 0.1 if pollutant in ('pm25', 'co') else 1.0
    if step == 0.1:
        truncated = math.floor(val * 10.0 + 1e-9) / 10.0
    else:
        truncated = float(math.floor(val + 1e-9))
    if truncated <= 0:
        return 1
    max_idx = min(len(bp_conc), len(bp_aqi)) - 1
    if truncated >= bp_conc[max_idx]:
        return bp_aqi[max_idx]
    for i in range(max_idx):
        i_lo = bp_aqi[0] if i == 0 else bp_aqi[i] + 1
        i_hi = bp_aqi[i + 1]
        c_lo = bp_conc[0] if i == 0 else round(bp_conc[i] + step, 1)
        c_hi = bp_conc[i + 1]
        if truncated <= c_hi:
            if truncated <= c_lo:
                return max(1, int(i_lo))
            raw = ((i_hi - i_lo) / (c_hi - c_lo)) * (truncated - c_lo) + i_lo
            return max(1, int(math.floor(raw + 0.5)))
    return 0


def calc_daily_aqi(day_dict, std='CN'):
    """按 HJ 633-2012 日评或 US EPA 2024 计算单日六项综合 AQI。"""
    vals = []
    if std == 'CN':
        for key in ('pm25', 'pm10', 'o3', 'no2', 'so2', 'co'):
            v = day_dict.get(key)
            if v is not None and v > 0:
                vals.append(calc_cn_iaqi(v, CN_DAILY_BP[key], CN_IAQI))
    else:
        for key in ('pm25', 'pm10', 'o3', 'no2', 'so2', 'co'):
            v = day_dict.get(key)
            if v is not None and v > 0:
                vals.append(calc_us_iaqi(key, v, US_2024_BP[key], US_AQI))
    return max(vals) if vals else 0


def calc_pm25_aqi(pm25_val, std='CN'):
    if pm25_val is None or pm25_val <= 0:
        return 0
    if std == 'CN':
        return calc_cn_iaqi(pm25_val, CN_DAILY_BP['pm25'], CN_IAQI)
    return calc_us_iaqi('pm25', pm25_val, US_2024_BP['pm25'], US_AQI)


def compute_year_trend_item(year, daily_map):
    """基于城市逐日记录计算单年度统计（严格对齐 history-data.ts 与 data-integrity.test.ts）。"""
    prefix = f'{year}-'
    days = [v for k, v in daily_map.items() if k.startswith(prefix) and isinstance(v, dict)]
    if not days:
        return None

    pm25_list = [d['pm25'] for d in days if d.get('pm25') is not None and d['pm25'] > 0]
    pm10_list = [d['pm10'] for d in days if d.get('pm10') is not None and d['pm10'] > 0]
    cn_aqis = [a for a in (calc_daily_aqi(d, 'CN') for d in days) if a > 0]
    us_aqis = [a for a in (calc_daily_aqi(d, 'US') for d in days) if a > 0]

    cn_pm25_aqis = [calc_pm25_aqi(v, 'CN') for v in pm25_list]
    us_pm25_aqis = [calc_pm25_aqi(v, 'US') for v in pm25_list]

    total_days = len(days)
    cn_valid = len(cn_aqis)
    us_valid = len(us_aqis)
    pm25_valid = len(pm25_list)

    cn_good = sum(1 for a in cn_aqis if a <= 100)
    us_good = sum(1 for a in us_aqis if a <= 100)
    cn_polluted = sum(1 for a in cn_aqis if a > 100)
    us_polluted = sum(1 for a in us_aqis if a > 100)
    cn_heavy = sum(1 for a in cn_aqis if a > 200)
    us_heavy = sum(1 for a in us_aqis if a > 150)

    cn_pm25_good = sum(1 for a in cn_pm25_aqis if a <= 100)
    us_pm25_good = sum(1 for a in us_pm25_aqis if a <= 100)
    cn_pm25_polluted = sum(1 for a in cn_pm25_aqis if a > 100)
    us_pm25_polluted = sum(1 for a in us_pm25_aqis if a > 100)

    return {
        'year': year,
        'daysCount': total_days,
        'pm25Avg': round(sum(pm25_list) / pm25_valid, 1) if pm25_valid else 0,
        'pm10Avg': round(sum(pm10_list) / len(pm10_list), 1) if pm10_list else 0,
        'aqiAvgCN': round(sum(cn_aqis) / cn_valid) if cn_valid else 0,
        'aqiAvgUS': round(sum(us_aqis) / us_valid) if us_valid else 0,
        'goodDaysRatioCN': round((cn_good / cn_valid) * 100) if cn_valid else 0,
        'goodDaysRatioUS': round((us_good / us_valid) * 100) if us_valid else 0,
        'pollutedDaysCN': cn_polluted,
        'pollutedDaysUS': us_polluted,
        'heavyPollutionDaysCN': cn_heavy,
        'heavyPollutionDaysUS': us_heavy,
        'goodDaysRatioPm25CN': round((cn_pm25_good / pm25_valid) * 100) if pm25_valid else 0,
        'goodDaysRatioPm25US': round((us_pm25_good / pm25_valid) * 100) if pm25_valid else 0,
        'pollutedDaysPm25CN': cn_pm25_polluted,
        'pollutedDaysPm25US': us_pm25_polluted,
    }


def parse_quotsoft_daily_csv(text):
    """
    解析 QuotSoft 每日全国城市逐小时宽表 CSV（严格遵循 HJ 663-2013 科学口径）：
    - PM2.5 / PM10 / NO2 / SO2 / CO：当日 00-23 时有效正值小时 >= 20h 的算术均值；
    - O3：严格计算当日日最大 8 小时滑动平均 (MDA8)：
        1) 优先取官方 `O3_8h_24h`（仅 hour >= 8，剔除 hour 0 前日结转值），有效窗口 >= 14；
        2) 若 `O3_8h_24h` 不足，再基于当日小时 `O3` 严格按 8 小时滑动窗口（每窗 >= 6 有效小时）计算 MDA8，有效窗口 >= 14；
        3) 最后回退官方 `O3_8h`（仅 hour >= 8，避免 hour 0-5 前日峰值污染），有效小时 >= 14；
        4) 严禁将 1 小时瞬时峰值 `O3` 直接当作日评 `o3` 落库。
    """
    if not text:
        return {}

    reader = csv.reader(io.StringIO(text.lstrip('\ufeff')))
    header = next(reader, None)
    if not header or len(header) < 4:
        return {}
    if header[0].strip().lower() != 'date' or header[2].strip().lower() != 'type':
        return {}

    cities = [c.strip() for c in header[3:]]
    # city -> metric -> list of (hour_int, float_val)
    city_hourly = defaultdict(lambda: defaultdict(list))

    wanted_types = {'PM2.5', 'PM10', 'O3', 'O3_8h', 'O3_8h_24h', 'NO2', 'SO2', 'CO'}
    for row in reader:
        if len(row) < 4:
            continue
        m_type = row[2].strip()
        if m_type not in wanted_types:
            continue
        try:
            hour = int(row[1].strip())
        except ValueError:
            continue
        if hour < 0 or hour > 23:
            continue

        row_len = len(row)
        for idx, cname in enumerate(cities):
            col_idx = idx + 3
            if col_idx >= row_len or not cname:
                continue
            v_str = row[col_idx].strip()
            if not v_str:
                continue
            try:
                val = float(v_str)
            except ValueError:
                continue
            if val > 0 and math.isfinite(val):
                city_hourly[cname][m_type].append((hour, val))

    day_res = {}
    for cname, metrics in city_hourly.items():
        p25 = [v for _, v in metrics.get('PM2.5', ())]
        p10 = [v for _, v in metrics.get('PM10', ())]
        no2 = [v for _, v in metrics.get('NO2', ())]
        so2 = [v for _, v in metrics.get('SO2', ())]
        co = [v for _, v in metrics.get('CO', ())]

        # O3 MDA8 (严格排除 hour 0..7 前日结转)
        o3_mda8 = None
        o3_8h_24h_today = [v for h, v in metrics.get('O3_8h_24h', ()) if h >= 8]
        if len(o3_8h_24h_today) >= MIN_VALID_HOURS_O3:
            o3_mda8 = round(max(o3_8h_24h_today), 1)
        else:
            # 直接从小时 O3 按 HJ 663-2013 计算 8 小时滑动平均（窗口 [h-7..h], h=7..23，每窗 >=6 有效小时）
            o3_by_hour = {h: v for h, v in metrics.get('O3', ())}
            if len(o3_by_hour) >= 14:
                rolling_avgs = []
                for end_h in range(7, 24):
                    win = [o3_by_hour[k] for k in range(end_h - 7, end_h + 1) if k in o3_by_hour]
                    if len(win) >= 6:
                        rolling_avgs.append(sum(win) / len(win))
                if len(rolling_avgs) >= MIN_VALID_HOURS_O3:
                    o3_mda8 = round(max(rolling_avgs), 1)
            if o3_mda8 is None:
                o3_8h_today = [v for h, v in metrics.get('O3_8h', ()) if h >= 8]
                if len(o3_8h_today) >= MIN_VALID_HOURS_O3:
                    o3_mda8 = round(max(o3_8h_today), 1)

        rec = {
            'pm25': round(sum(p25) / len(p25), 1) if len(p25) >= MIN_VALID_HOURS_24H else None,
            'pm10': round(sum(p10) / len(p10), 1) if len(p10) >= MIN_VALID_HOURS_24H else None,
            'o3': o3_mda8,
            'no2': round(sum(no2) / len(no2), 1) if len(no2) >= MIN_VALID_HOURS_24H else None,
            'so2': round(sum(so2) / len(so2), 1) if len(so2) >= MIN_VALID_HOURS_24H else None,
            'co': round(sum(co) / len(co), 2) if len(co) >= MIN_VALID_HOURS_24H else None,
        }
        if any(v is not None for v in rec.values()):
            day_res[cname] = rec

    return day_res
