import { describe, it, expect } from 'vitest';
import {
  calculatePM25AQI,
  calculateCNIAQI,
  calculateUSIAQI,
  convertIAQIToConcentration,
  convertWaqiIAQIToConcentration,
  evaluateAQI,
  WHO_2021_GUIDELINES,
} from '@/lib/aqi-calculator';

describe('AQI Calculator (US EPA 2024 & CN HJ 633-2012 Hourly/Daily)', () => {
  it('enforces US EPA 2024 PM2.5 discrete breakpoints & truncation (9.0 Good, 9.1 Moderate, 55.5 Unhealthy)', () => {
    expect(calculatePM25AQI(0, 'US')).toBe(0);
    expect(calculatePM25AQI(9.0, 'US')).toBe(50);
    expect(calculatePM25AQI(9.1, 'US')).toBe(51);
    expect(calculatePM25AQI(12.0, 'US')).toBeGreaterThan(50); // Under 2024 rule, 12.0 is Moderate, not Good!
    expect(calculatePM25AQI(35.4, 'US')).toBe(100);
    expect(calculatePM25AQI(35.5, 'US')).toBe(101);
    expect(calculatePM25AQI(55.4, 'US')).toBe(150);
    expect(calculatePM25AQI(55.5, 'US')).toBe(151);
    expect(calculatePM25AQI(125.4, 'US')).toBe(200);
    expect(calculatePM25AQI(125.5, 'US')).toBe(201);
    expect(calculatePM25AQI(225.4, 'US')).toBe(300);
    expect(calculatePM25AQI(325.4, 'US')).toBe(500);
    expect(calculatePM25AQI(600, 'US')).toBe(500);
  });

  it('enforces CN HJ 633-2012 §4.1 ceiling rounding and hourly vs daily breakpoints', () => {
    // HJ 633-2012 §4.1 mandates ceiling rounding: 35.0 -> 50 (优), 35.1 -> 51 (良), 75.1 -> 101 (轻度污染)
    expect(calculatePM25AQI(35.0, 'CN')).toBe(50);
    expect(calculatePM25AQI(35.1, 'CN')).toBe(51);
    expect(calculatePM25AQI(75.0, 'CN')).toBe(100);
    expect(calculatePM25AQI(75.1, 'CN')).toBe(101);

    // NO2 = 80 ug/m3: daily ceiling for IAQI 100, but only IAQI 40 on 1h scale
    const hourlyNO2 = calculateCNIAQI({ no2: 80 }, 'hourly').no2;
    const dailyNO2 = calculateCNIAQI({ no2: 80 }, 'daily').no2;
    expect(hourlyNO2).toBe(40);
    expect(dailyNO2).toBe(100);

    // O3 = 160 ug/m3: daily O3_8h IAQI = 100, hourly O3_1h IAQI = 50
    expect(calculateCNIAQI({ o3: 160 }, 'hourly').o3).toBe(50);
    expect(calculateCNIAQI({ o3: 160 }, 'daily').o3).toBe(100);

    // SO2 = 150 ug/m3: daily IAQI = 100, hourly IAQI = 50
    expect(calculateCNIAQI({ so2: 150 }, 'hourly').so2).toBe(50);
    expect(calculateCNIAQI({ so2: 150 }, 'daily').so2).toBe(100);

    // CO = 4 mg/m3: daily IAQI = 100, hourly IAQI = 40
    expect(calculateCNIAQI({ co: 4 }, 'hourly').co).toBe(40);
    expect(calculateCNIAQI({ co: 4 }, 'daily').co).toBe(100);
  });

  it('round-trips IAQI <-> concentration accurately under US EPA 2024', () => {
    const conc = convertIAQIToConcentration('pm25', 50, 'US');
    expect(conc).toBe(9.0);
    expect(calculatePM25AQI(conc, 'US')).toBe(50);

    const conc150 = convertIAQIToConcentration('pm25', 150, 'US');
    expect(conc150).toBe(55.4);
    expect(calculateUSIAQI({ pm25: conc150 }).pm25).toBe(150);

    // Exact 25°C 1atm O3 8h Good ceiling: 54 ppb * (48 / 24.45) = 106.0 ug/m3 -> US AQI 50
    expect(calculateUSIAQI({ o3: 106 }).o3).toBe(50);
  });

  it('decodes WAQI upstream IAQI using EPA 2012 breakpoints (incl. AQI 400 bend) while evaluating display under EPA 2024 & CN HJ 633', () => {
    // WAQI live & historical feeds encode 12.0 ug/m3 as IAQI 50 (EPA 2012)
    const pm25FromWaqi50 = convertWaqiIAQIToConcentration('pm25', 50);
    expect(pm25FromWaqi50).toBe(12.0);
    // Re-evaluating the recovered 12.0 ug/m3 under platform EPA 2024 yields Moderate (56)
    expect(calculatePM25AQI(pm25FromWaqi50, 'US')).toBe(56);
    // And under CN HJ 633-2012 §4.1 ceiling rounding yields 18 (ceil(12/35 * 50) = ceil(17.14) = 18)
    expect(calculatePM25AQI(pm25FromWaqi50, 'CN')).toBe(18);

    // Heavy episode: WAQI IAQI 200 -> 150.4 ug/m3 (EPA 2012), not 125.4 ug/m3
    const pm25FromWaqi200 = convertWaqiIAQIToConcentration('pm25', 200);
    expect(pm25FromWaqi200).toBe(150.4);
    expect(calculatePM25AQI(pm25FromWaqi200, 'CN')).toBe(201);
    expect(calculatePM25AQI(pm25FromWaqi200, 'US')).toBe(226);

    // Hazardous AQI 400 bend (EPA 2012): PM2.5 = 350.4 ug/m3, PM10 = 504 ug/m3
    expect(convertWaqiIAQIToConcentration('pm25', 400)).toBe(350.4);
    expect(convertWaqiIAQIToConcentration('pm10', 400)).toBe(504);
  });

  it('isolates PM2.5 strictly when onlyPm25 = true (no max with O3/PM10)', () => {
    const pollutants = { pm25: 9.0, o3: 240, pm10: 300 };
    const compUS = evaluateAQI(pollutants, 'US', false);
    const pm25OnlyUS = evaluateAQI(pollutants, 'US', true);

    expect(compUS.aqi).toBeGreaterThan(200);
    expect(compUS.primaryPollutant).toBe('o3');
    expect(pm25OnlyUS.aqi).toBe(50);
    expect(pm25OnlyUS.primaryPollutant).toBe('pm25');
  });

  it('handles missing/invalid concentrations honestly with AQI 0 & No Data', () => {
    const res = evaluateAQI({}, 'CN');
    expect(res.aqi).toBe(0);
    expect(res.level).toBe('暂无数据');
  });

  it('exposes WHO 2021 AQG reference guidelines from shared config', () => {
    expect(WHO_2021_GUIDELINES.pm25Annual).toBe(5);
    expect(WHO_2021_GUIDELINES.pm25Daily).toBe(15);
  });
});
