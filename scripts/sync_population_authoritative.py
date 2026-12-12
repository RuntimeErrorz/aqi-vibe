# -*- coding: utf-8 -*-
"""
AQI Vibe - 全球与国内城市人口权威同步脚本（方案 A + 欧美日澳官方都会区校准）

口径规范：
1. 国内城市（行政市域常住人口）：
   - 优先采用各地统计局《2024年国民经济和社会发展统计公报》核验常住人口；
   - 暂未收录 2024 公报的中小地州诚实沿用 2020 第七次全国人口普查官方值；
   - 严禁使用硬编码兜底值，缺失即留空不写 population 字段。
2. 海外城市（GeoNames cities5000 官方库 + 核心区极小名城官方都会区校准）：
   - 37 座核心市区面积极小/行政碎片化的欧美日澳代表性都会，采用 2024 官方统计机构发布
     的都会区/都府口径（US Census MSA / Statistics Canada CMA / INSEE / ONS / Statbel /
     ISTAT / INE / SCB / CSO / FSO / 日本总务省 / ABS GCCSA），并显式标注
     `populationScope: "metro"` 供前端透明提示；
   - 其余海外城市严格按 `国家代码 + 球面距离 ≤ 35km + 名称精确匹配` 从开源权威库
     GeoNames `cities5000.txt` (CC BY 4.0) 提取官方人口；
   - 彻底废除 `450,000` 伪兜底，匹配不到权威记录的城市诚实删除 `population` 字段。
"""

import argparse
import io
import json
import math
import os
import re
import sys
import tempfile
import unicodedata
import urllib.request
import zipfile

if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')

from enricher_tables import DOMESTIC_POPULATION_MAP
from enricher_extensions import DOMESTIC_EXTRA

GEONAMES_CITIES5000_URL = 'https://download.geonames.org/export/dump/cities5000.zip'

# 1. 中国主要城市 2024 年末常住人口（来源：各地统计局 2024 年统计公报 / 人口变动抽样调查公报，单位：人）
DOMESTIC_2024_COMMUNIQUE = {
    # 直辖市
    '重庆': 31905000,
    '上海': 24803000,
    '北京': 21832000,
    '天津': 13640000,
    # 千万级及重点副省级/省会/地级市
    '成都': 21474000,
    '广州': 18978000,
    '深圳': 17990000,
    '武汉': 13809000,
    '西安': 13168000,
    '郑州': 13086000,
    '苏州': 12987000,
    '杭州': 12624000,
    '石家庄': 11246600,
    '临沂': 10848400,
    '长沙': 10617000,
    '东莞': 10570800,
    '青岛': 10442500,
    '合肥': 10002000,
    '哈尔滨': 9858000,
    '温州': 9852000,
    '宁波': 9777000,
    '佛山': 9698900,
    '南京': 9577000,
    '济南': 9515000,
    '南阳': 9454000,
    '潍坊': 9319900,
    '沈阳': 9243000,
    '邯郸': 9182100,
    '长春': 9085100,
    '保定': 9046200,
    '徐州': 9010000,
    '南宁': 8971900,
    '泉州': 8914000,
    '昆明': 8687000,
    '福州': 8501000,
    '济宁': 8187300,
    '南通': 7750000,
    '大连': 7544000,
    '无锡': 7505000,
    '沧州': 7227700,
    '烟台': 7035200,
    '南昌': 6670400,
    '贵阳': 6602500,
    '惠州': 6116800,
    '嘉兴': 5608000,
    '太原': 5514700,
    '绍兴': 5429000,
    '常州': 5386000,
    '厦门': 5350000,
    '中山': 4494600,
    '兰州': 4436500,
    '乌鲁木齐': 4128400,
    '呼和浩特': 3639400,
    '海口': 3031400,
    '银川': 2914700,
    '珠海': 2518500,
    '西宁': 2481000,
    '拉萨': 876400,
}

# 2. 欧美/日澳核心市区极小名城官方 2024 都会区/都府校准表（前端将透明标注「都会区人口」）
OVERSEAS_METRO_CALIBRATION_2024 = {
    # 美国 (U.S. Census Bureau Vintage 2024 MSA)
    'gl-newyork': 20080087,
    'gl-losangeles': 12906895,
    'gl-chicago': 9411198,
    'gl-dallas': 8353600,
    'gl-houston': 7777907,
    'gl-atlanta': 6420229,
    'gl-washington': 6415518,
    'gl-miami': 6399981,
    'gl-philadelphia': 6313158,
    'gl-phoenix': 5169873,
    'gl-boston': 5022230,
    'gl-sanfrancisco': 4623434,
    'gl-seattle': 4118815,
    'gl-san-diego': 3345000,
    'gl-denver': 3081092,
    'gl-portland': 2531245,
    # 加拿大 (Statistics Canada 2024 CMA)
    'gl-toronto': 7106379,
    'gl-montreal': 4615154,
    'gl-vancouver': 3081721,
    # 欧洲 (官方都会区 / 大区 2024 统计)
    'gl-paris': 12350000,        # INSEE Île-de-France / Greater Paris
    'gl-london': 9149646,        # ONS Greater London mid-2024
    'gl-madrid': 7004917,        # INE Comunidad de Madrid 2024
    'gl-barcelona': 3398219,     # AMB Àrea Metropolitana de Barcelona 2024
    'gl-milan': 3249675,         # ISTAT Città metropolitana di Milano 2024
    'gl-athens': 3153000,        # ELSTAT Greater Athens
    'gl-lisbon': 3010000,        # INE Área Metropolitana de Lisboa 2024
    'gl-manchester': 2810000,    # ONS Greater Manchester
    'gl-stockholm': 2473307,     # SCB Stockholms län 2024
    'gl-zurich': 1595571,        # FSO Kanton Zürich 2024
    'gl-dublin': 1534900,        # CSO Greater Dublin 2024
    'gl-amsterdam': 1450000,     # CBS Greater Amsterdam
    'gl-copenhagen': 1391000,    # Statistics Denmark Greater Copenhagen
    'gl-brussels': 1249597,      # Statbel Brussels-Capital Region 2024
    # 日本与澳大利亚 (官方都府 / ABS Greater Capital City 2024)
    'gl-tokyo': 14270748,        # Statistics Bureau of Japan Tokyo-to Oct 2024
    'gl-osaka': 8760000,         # Osaka Prefecture 2024
    'gl-sydney': 5561448,        # ABS Greater Sydney June 2024
    'gl-melbourne': 5400000,     # ABS Greater Melbourne June 2024
}

# 明确拼写变体映射（仅用于 GeoNames 官方英文/拉丁转写对齐）
GEONAMES_EXACT_ALIASES = {
    'gl-zaporizhia': ['zaporizhzhya', 'zaporizhzhia'],
}

# 修正历史入库时被同名异国城市污染的 5 组坐标（GeoNames 官方 PPLA/PPLA2 坐标）
COORDINATE_CORRECTIONS = {
    'gl-saint-paul': (44.9444, -93.0933),    # US Minnesota (原错指留尼汪岛)
    'gl-salamanca': (40.9688, -5.6639),      # ES Salamanca (原错指墨西哥)
    'gl-los-angeles': (-37.4697, -72.3537),  # CL Biobío (原错指美国洛杉矶)
    'gl-worcester': (-33.6465, 19.4485),     # ZA Western Cape (原错指美国麻省)
    'gl-mysore': (12.2979, 76.6393),         # IN Mysuru (原错指班加罗尔)
}


def norm_name(s: str) -> str:
    s = unicodedata.normalize('NFKD', s or '').encode('ascii', 'ignore').decode('ascii').lower()
    return re.sub(r'[^a-z0-9]+', ' ', s).strip()


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2.0 * r * math.asin(math.sqrt(a))


def load_geonames_index(geonames_txt: str):
    by_country = {}
    with open(geonames_txt, 'r', encoding='utf-8') as f:
        for line in f:
            cols = line.rstrip('\n').split('\t')
            if len(cols) < 15:
                continue
            if not cols[14].isdigit():
                continue
            pop = int(cols[14])
            if pop <= 0:
                continue
            cc = cols[8].upper()
            names = set()
            for raw in (cols[1], cols[2]):
                n = norm_name(raw)
                if n:
                    names.add(n)
            if cols[3]:
                for alt in cols[3].split(','):
                    n = norm_name(alt)
                    if n:
                        names.add(n)
            by_country.setdefault(cc, []).append(
                (cols[1], float(cols[4]), float(cols[5]), pop, names)
            )
    return by_country


def ensure_geonames_file(provided_path: str | None) -> str:
    if provided_path and os.path.exists(provided_path):
        return provided_path
    cache_dir = os.path.join(tempfile.gettempdir(), 'aqi_vibe_geonames')
    os.makedirs(cache_dir, exist_ok=True)
    txt_path = os.path.join(cache_dir, 'cities5000.txt')
    if os.path.exists(txt_path):
        return txt_path
    zip_path = os.path.join(cache_dir, 'cities5000.zip')
    print(f'Downloading GeoNames cities5000.zip -> {zip_path} ...')
    urllib.request.urlretrieve(GEONAMES_CITIES5000_URL, zip_path)
    with zipfile.ZipFile(zip_path, 'r') as zf:
        zf.extract('cities5000.txt', cache_dir)
    return txt_path


def match_geonames(city: dict, geo_by_country: dict) -> int | None:
    cc = city['country'].upper()
    cid = city['id']
    raw_en = city['nameEn']
    clean_en = re.sub(r'\s+city$', '', raw_en, flags=re.IGNORECASE).strip()
    slug = re.sub(r'-city$', '', cid.replace('gl-', '').replace('us-', ''))
    q_names = {norm_name(raw_en), norm_name(clean_en), norm_name(slug)}
    for alias in GEONAMES_EXACT_ALIASES.get(cid, []):
        q_names.add(norm_name(alias))
    q_names.discard('')

    hits = []
    for gname, glat, glon, gpop, gnames in geo_by_country.get(cc, []):
        dist = haversine_km(city['latitude'], city['longitude'], glat, glon)
        if dist <= 35.0 and (q_names & gnames):
            hits.append((0 if dist <= 15.0 else 1, -gpop, dist, gpop, gname))
    if hits:
        hits.sort()
        return hits[0][3]
    return None


def main():
    parser = argparse.ArgumentParser(description='Sync authoritative city population into lib/constants/cities.ts')
    parser.add_argument('--geonames', type=str, default=None, help='Path to extracted GeoNames cities5000.txt')
    parser.add_argument('--dry-run', action='store_true', help='Audit without writing lib/constants/cities.ts')
    args = parser.parse_args()

    geonames_path = ensure_geonames_file(args.geonames)
    geo_by_country = load_geonames_index(geonames_path)

    cities_ts_path = os.path.join('lib', 'constants', 'cities.ts')
    with open(cities_ts_path, 'r', encoding='utf-8') as f:
        original_code = f.read()

    start_marker = 'export const CITIES_REGISTRY: CityMeta[] = ['
    start_idx = original_code.find(start_marker)
    end_marker = '];\n\nexport function findCity'
    end_idx = original_code.find(end_marker, start_idx)
    if end_idx == -1:
        end_marker = '];'
        end_idx = original_code.find(end_marker, start_idx)

    array_content = original_code[start_idx + len(start_marker):end_idx]
    cities = [json.loads(m) for m in re.findall(r'\{[^{}]*\}', array_content)]

    domestic_census = dict(DOMESTIC_POPULATION_MAP)
    domestic_census.update(DOMESTIC_EXTRA)

    stats = {
        'domestic_2024': 0,
        'domestic_census_2020': 0,
        'domestic_missing': 0,
        'global_metro_2024': 0,
        'global_geonames': 0,
        'global_missing': 0,
    }
    missing_list = []

    for c in cities:
        c.pop('populationScope', None)
        if c['id'] in COORDINATE_CORRECTIONS:
            c['latitude'], c['longitude'] = COORDINATE_CORRECTIONS[c['id']]

        if c.get('isDomestic'):
            name = c['nameZh']
            clean_name = re.sub(r'(市|地区|盟|自治州|特别行政区)$', '', name)
            if name in DOMESTIC_2024_COMMUNIQUE:
                c['population'] = DOMESTIC_2024_COMMUNIQUE[name]
                stats['domestic_2024'] += 1
            elif clean_name in DOMESTIC_2024_COMMUNIQUE:
                c['population'] = DOMESTIC_2024_COMMUNIQUE[clean_name]
                stats['domestic_2024'] += 1
            else:
                pop = domestic_census.get(name) or domestic_census.get(clean_name)
                if not pop:
                    for k, v in domestic_census.items():
                        if name.startswith(k) or k.startswith(name):
                            pop = v
                            break
                if pop and pop > 0:
                    c['population'] = int(pop)
                    stats['domestic_census_2020'] += 1
                else:
                    geo_pop = match_geonames(c, geo_by_country)
                    if geo_pop:
                        c['population'] = geo_pop
                        stats['global_geonames'] += 1
                    else:
                        c.pop('population', None)
                        stats['domestic_missing'] += 1
                        missing_list.append((c['id'], c['nameZh'], c['country']))
            continue

        cid = c['id']
        if cid in OVERSEAS_METRO_CALIBRATION_2024:
            c['population'] = OVERSEAS_METRO_CALIBRATION_2024[cid]
            c['populationScope'] = 'metro'
            stats['global_metro_2024'] += 1
            continue

        geo_pop = match_geonames(c, geo_by_country)
        if geo_pop:
            c['population'] = geo_pop
            stats['global_geonames'] += 1
        else:
            c.pop('population', None)
            stats['global_missing'] += 1
            missing_list.append((c['id'], c['nameZh'], c['country']))

    print('=== Population Sync Summary ===')
    for k, v in stats.items():
        print(f'  {k}: {v}')
    if missing_list:
        print(f'  Omitted (no authoritative match within 35km): {missing_list}')

    if args.dry_run:
        return

    formatted_items = [
        '  ' + json.dumps(c, ensure_ascii=False, indent=2).replace('\n', '\n  ')
        for c in cities
    ]
    new_array_str = '[\n' + ',\n'.join(formatted_items) + '\n]'
    updated_code = original_code[:start_idx + len(start_marker) - 1] + new_array_str + original_code[end_idx + 1:]

    with open(cities_ts_path, 'w', encoding='utf-8') as f:
        f.write(updated_code)
    print(f'Updated {cities_ts_path} ({len(cities)} cities).')


if __name__ == '__main__':
    main()
