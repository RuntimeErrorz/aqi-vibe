#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Unit tests for Python scientific AQI standard SSOT & R2 client safety guards."""

import os
import sys
import unittest
import urllib.error
from unittest.mock import patch

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO_ROOT, 'scripts'))

from aqi_standards import (  # noqa: E402
    calc_cn_iaqi,
    calc_daily_aqi,
    calc_pm25_aqi,
    calc_us_iaqi,
    CN_DAILY_BP,
    US_2024_BP,
    parse_quotsoft_daily_csv,
)
from r2_client import R2Client  # noqa: E402


class TestAqiStandardsParity(unittest.TestCase):
    def test_cn_hj633_ceiling_rounding(self):
        # HJ 633-2012 §4.1 mandates ceiling rounding
        self.assertEqual(calc_pm25_aqi(35.0, 'CN'), 50)
        self.assertEqual(calc_pm25_aqi(35.1, 'CN'), 51)
        self.assertEqual(calc_pm25_aqi(75.0, 'CN'), 100)
        self.assertEqual(calc_pm25_aqi(75.1, 'CN'), 101)
        self.assertEqual(calc_pm25_aqi(12.0, 'CN'), 18)
        self.assertEqual(calc_pm25_aqi(150.4, 'CN'), 201)
        self.assertEqual(calc_pm25_aqi(0.1, 'CN'), 1)

    def test_us_epa2024_discrete_bands_and_truncation(self):
        # 40 CFR Part 58 Appendix G (effective May 6, 2024)
        self.assertEqual(calc_pm25_aqi(9.0, 'US'), 50)
        self.assertEqual(calc_pm25_aqi(9.1, 'US'), 51)
        self.assertEqual(calc_pm25_aqi(12.0, 'US'), 56)
        self.assertEqual(calc_pm25_aqi(35.4, 'US'), 100)
        self.assertEqual(calc_pm25_aqi(35.5, 'US'), 101)
        self.assertEqual(calc_pm25_aqi(55.4, 'US'), 150)
        self.assertEqual(calc_pm25_aqi(55.5, 'US'), 151)
        self.assertEqual(calc_pm25_aqi(125.4, 'US'), 200)
        self.assertEqual(calc_pm25_aqi(125.5, 'US'), 201)
        self.assertEqual(calc_pm25_aqi(150.4, 'US'), 226)
        self.assertEqual(calc_pm25_aqi(325.4, 'US'), 500)
        # PM10 400 bend (504 ug/m3)
        self.assertEqual(calc_us_iaqi('pm10', 504, US_2024_BP['pm10']), 400)

    def test_parse_quotsoft_o3_mda8_excludes_hour0_carryover_and_1h_peak(self):
        # Synthetic CSV: hour 0 has yesterday's 240 carryover, hourly O3 peaks at 180,
        # while today's hours 8..23 O3_8h_24h peaks at 112.0.
        rows = ['date,hour,type,北京']
        for h in range(24):
            rows.append(f'20240501,{h},PM2.5,20')
            rows.append(f'20240501,{h},O3,{180 if h == 15 else 60}')
            if h == 0:
                rows.append('20240501,0,O3_8h,240')
                rows.append('20240501,0,O3_8h_24h,240')
            elif h >= 8:
                val = 112 if h == 20 else 80
                rows.append(f'20240501,{h},O3_8h,{val}')
                rows.append(f'20240501,{h},O3_8h_24h,{val}')
        parsed = parse_quotsoft_daily_csv('\n'.join(rows))
        self.assertIn('北京', parsed)
        self.assertEqual(parsed['北京']['pm25'], 20.0)
        # Must pick today's MDA8 (112.0), NOT yesterday's hour-0 carryover (240) and NOT 1h peak (180)!
        self.assertEqual(parsed['北京']['o3'], 112.0)

    def test_parse_real_local_quotsoft_sample_if_present(self):
        sample = os.path.join(REPO_ROOT, 'data', 'raw', 'china_cities_20240501.csv')
        if not os.path.exists(sample):
            return
        with open(sample, 'r', encoding='utf-8-sig') as f:
            parsed = parse_quotsoft_daily_csv(f.read())
        self.assertIn('北京', parsed)
        # Raw 2024-05-01 Beijing has 1h peak=118.0 and official MDA8=112.0
        self.assertEqual(parsed['北京']['o3'], 112.0)
        self.assertEqual(calc_daily_aqi({'o3': 112.0}, 'CN'), calc_cn_iaqi(112.0, CN_DAILY_BP['o3']))

    def test_r2_client_put_404_raises_instead_of_silent_success(self):
        client = R2Client('https://acct.r2.cloudflarestorage.com', 'ak', 'sk', 'missing-bucket')

        def fake_urlopen(req, timeout=30):
            raise urllib.error.HTTPError(req.full_url, 404, 'Not Found', {}, None)

        with patch('urllib.request.urlopen', side_effect=fake_urlopen):
            # GET 404 -> returns None cleanly
            self.assertIsNone(client.get_bytes('missing.json'))
            # PUT 404 (e.g. NoSuchBucket) -> MUST raise RuntimeError!
            with self.assertRaises(RuntimeError):
                client.put_bytes('history_summary.json', b'{}')


if __name__ == '__main__':
    unittest.main()
