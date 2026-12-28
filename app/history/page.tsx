'use client';

import React, { useState, useEffect, useMemo, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { useStandard } from '@/components/StandardContext';
import { CITIES_REGISTRY, findCity, DOMESTIC_CITY_COUNT, GLOBAL_CITY_COUNT } from '@/lib/constants/cities';
import {
  getAnnualTrends,
  get365CalendarHeatmap,
  getCityAvailableYears,
  fetchCityDailyHistory,
  hasCityHistory,
  isHistorySummaryLoaded,
  loadHistorySummary,
  aggregateMonthlySeasonality,
} from '@/lib/services/history-data';
import { CalendarHeatmap } from '@/components/CalendarHeatmap';
import { AnnualTrendChart } from '@/components/AnnualTrendChart';
import { SeasonalChart } from '@/components/SeasonalChart';
import { CitySearchAutocomplete } from '@/components/CitySearchAutocomplete';
import {
  History,
  Download,
  TrendingDown,
  TrendingUp,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Gauge,
} from 'lucide-react';
import { getCNEvaluation, getUSEvaluation, calculatePM25AQI } from '@/lib/aqi-calculator';

function HistoryPageContent() {
  const { standard, onlyPm25, favoriteCityId, activeCityId, setActiveCityId, mounted } = useStandard();
  const searchParams = useSearchParams();
  const cityParam = searchParams.get('city');
  const yearParam = searchParams.get('year');

  const [summaryReady, setSummaryReady] = useState(() => isHistorySummaryLoaded());
  const [initReady, setInitReady] = useState(false);
  const [selectedCityId, setSelectedCityId] = useState<string>(() => {
    if (cityParam) {
      const found = findCity(cityParam);
      if (found) return found.id;
    }
    const active = findCity(activeCityId);
    if (active) return active.id;
    return 'cn-chengdu';
  });
  const mountAlignedRef = React.useRef(false);
  const initStartedRef = React.useRef(false);
  const [cityAligned, setCityAligned] = useState<boolean>(() => Boolean(cityParam && findCity(cityParam)));

  // 第一阶段：挂载即刻对齐 URL/最爱/当前城市，不等 1.8MB history_summary.json 加载完，彻底杜绝搜索框长时间闪现「成都」
  useEffect(() => {
    if (!mounted || mountAlignedRef.current) return;
    mountAlignedRef.current = true;
    if (cityParam) {
      const found = findCity(cityParam);
      if (found) {
        setSelectedCityId(found.id);
        if (found.id !== activeCityId) setActiveCityId(found.id);
      }
    } else {
      const target = findCity(activeCityId) || findCity(favoriteCityId);
      if (target) {
        setSelectedCityId(target.id);
      }
    }
    setCityAligned(true);
  }, [mounted, cityParam, activeCityId, favoriteCityId, setActiveCityId]);

  // 第二阶段：摘要就绪后校验所选城市是否存在历史归档，不存在时安全回落，并解锁 URL 同步与逐日拉取
  useEffect(() => {
    if (!mounted || !summaryReady || initStartedRef.current) return;
    initStartedRef.current = true;
    if (cityParam) {
      const found = findCity(cityParam);
      if (found && hasCityHistory(found.id)) {
        setSelectedCityId(found.id);
        if (found.id !== activeCityId) setActiveCityId(found.id);
      } else {
        const fallbackId = hasCityHistory(favoriteCityId) ? favoriteCityId : 'cn-chengdu';
        setSelectedCityId(fallbackId);
      }
    } else {
      const targetId = hasCityHistory(activeCityId)
        ? activeCityId
        : hasCityHistory(favoriteCityId)
        ? favoriteCityId
        : 'cn-chengdu';
      setSelectedCityId(targetId);
    }
    setInitReady(true);
  }, [mounted, summaryReady, cityParam, activeCityId, favoriteCityId, setActiveCityId]);

  // 响应 Header 全局城市切换器
  useEffect(() => {
    if (!initReady || !summaryReady) return;
    if (activeCityId && activeCityId !== selectedCityId && hasCityHistory(activeCityId)) {
      setSelectedCityId(activeCityId);
    }
  }, [activeCityId, initReady, summaryReady, selectedCityId]);

  const userPinnedYearRef = React.useRef<boolean>(Boolean(yearParam));
  const [selectedYear, setSelectedYear] = useState<number>(() => {
    if (yearParam) {
      const parsedYear = Number(yearParam);
      if (!isNaN(parsedYear)) return parsedYear;
    }
    return new Date().getFullYear();
  });

  const [dailyRecords, setDailyRecords] = useState<Record<string, any>>({});
  const [loadingDaily, setLoadingDaily] = useState(false);

  // 异步按需加载 1.8MB history_summary.json（绝不静态打包进 JS）
  useEffect(() => {
    if (!isHistorySummaryLoaded()) {
      loadHistorySummary().then(() => setSummaryReady(true));
    }
  }, []);

  useEffect(() => {
    if (yearParam && !initReady) {
      const parsedYear = Number(yearParam);
      if (!isNaN(parsedYear)) {
        setSelectedYear(parsedYear);
      }
    }
  }, [yearParam, initReady]);

  const rawCity = findCity(selectedCityId);
  const city =
    rawCity && (!summaryReady || hasCityHistory(rawCity.id))
      ? rawCity
      : findCity('cn-chengdu') || CITIES_REGISTRY[0];

  const annualTrends = useMemo(
    () => (summaryReady ? getAnnualTrends(city.id, standard, onlyPm25) : []),
    [summaryReady, city.id, standard, onlyPm25]
  );

  const availableYears = useMemo(
    () => (summaryReady ? getCityAvailableYears(city.id) : []),
    [summaryReady, city.id]
  );

  // 默认始终展示当前城市最新有数据的年份（国内自动 2026、国外自动 2025）；
  // 若用户通过 URL 或下拉框明确指定了年份，仅在该城市缺失该年份时回落到最新年份。
  useEffect(() => {
    if (availableYears.length === 0) return;
    if (!userPinnedYearRef.current) {
      if (selectedYear !== availableYears[0]) {
        setSelectedYear(availableYears[0]);
      }
      return;
    }
    if (!availableYears.includes(selectedYear)) {
      setSelectedYear(availableYears[0]);
    }
  }, [city.id, availableYears, selectedYear]);

  // URL 深度链接同步 (?city=...&year=...)：等待年份与当前城市可用年份对齐后再写入，杜绝 replaceState 乒乓与短暂闪跳
  useEffect(() => {
    if (typeof window === 'undefined' || !summaryReady || !initReady) return;
    if (availableYears.length > 0 && !availableYears.includes(selectedYear)) return;
    if (!userPinnedYearRef.current && availableYears.length > 0 && selectedYear !== availableYears[0]) {
      return;
    }
    const url = new URL(window.location.href);
    const nextYearStr = String(selectedYear);
    if (url.searchParams.get('city') === city.id && url.searchParams.get('year') === nextYearStr) {
      return;
    }
    url.searchParams.set('city', city.id);
    url.searchParams.set('year', nextYearStr);
    window.history.replaceState({}, '', url.toString());
  }, [city.id, selectedYear, availableYears, summaryReady, initReady]);

  // 异步获取逐日实测全量历史：等待初始城市对齐后再拉取，彻底杜绝先误拉默认城市再切换
  useEffect(() => {
    if (!summaryReady || !initReady) return;
    let active = true;
    setDailyRecords({});
    setLoadingDaily(true);
    fetchCityDailyHistory(city.id).then((daily) => {
      if (active) {
        setDailyRecords(daily);
        setLoadingDaily(false);
      }
    });
    return () => {
      active = false;
    };
  }, [city.id, summaryReady, initReady]);

  const calendarData = useMemo(
    () => get365CalendarHeatmap(city.id, selectedYear, standard, dailyRecords, onlyPm25),
    [city.id, selectedYear, standard, dailyRecords, onlyPm25]
  );

  const monthlySelectedYear = useMemo(
    () => aggregateMonthlySeasonality(dailyRecords, standard, onlyPm25, selectedYear),
    [dailyRecords, standard, onlyPm25, selectedYear]
  );

  const monthlyAllYears = useMemo(
    () => aggregateMonthlySeasonality(dailyRecords, standard, onlyPm25),
    [dailyRecords, standard, onlyPm25]
  );

  const firstYearObj = annualTrends[0];
  const currentYearObj = annualTrends.find((t) => t.year === selectedYear);
  const prevYearObj = annualTrends.find((t) => t.year === selectedYear - 1);

  const validAqiDays = calendarData.filter((d) => typeof d.aqi === 'number' && d.aqi > 0);
  // AGENTS.md §10.4: 统计优良率与污染天数分母必须严格仅计有效正值项 (aqi > 0)
  const validTotalDays = calendarData.length > 0 ? validAqiDays.length : (currentYearObj?.daysCount ?? 0);
  const compliantDaysCount =
    calendarData.length > 0
      ? validAqiDays.filter((d) => d.aqi <= 100).length
      : Math.max(0, validTotalDays - (currentYearObj?.pollutedDays ?? 0));
  const compliantRatio =
    calendarData.length > 0 && validTotalDays > 0
      ? Math.round((compliantDaysCount / validTotalDays) * 100)
      : (currentYearObj?.goodDaysRatio ?? 0);
  const pollutedDaysCount =
    calendarData.length > 0
      ? validAqiDays.filter((d) => d.aqi > 100).length
      : (currentYearObj?.pollutedDays ?? 0);

  const firstYearPM25 = firstYearObj?.pm25Avg || 0;
  const validPm25Days = calendarData.filter((d) => typeof d.pm25 === 'number' && d.pm25 > 0);
  const currentYearPM25 =
    currentYearObj?.pm25Avg ??
    (validPm25Days.length > 0
      ? Math.round((validPm25Days.reduce((acc, d) => acc + (d.pm25 as number), 0) / validPm25Days.length) * 10) / 10
      : 0);

  const dailyAvgAQI =
    validAqiDays.length > 0
      ? Math.round(validAqiDays.reduce((acc, d) => acc + d.aqi, 0) / validAqiDays.length)
      : (currentYearObj?.aqiAvg ?? 0);

  const avgAQI = onlyPm25
    ? currentYearPM25 > 0
      ? calculatePM25AQI(currentYearPM25, standard, 'daily')
      : dailyAvgAQI
    : dailyAvgAQI;

  const avgEvaluation = standard === 'CN' ? getCNEvaluation(avgAQI) : getUSEvaluation(avgAQI);
  const isBaselineYear = Boolean(firstYearObj && selectedYear === firstYearObj.year);

  const baselineRate =
    !isBaselineYear && firstYearPM25 > 0 && currentYearPM25 > 0
      ? (((currentYearPM25 - firstYearPM25) / firstYearPM25) * 100).toFixed(1)
      : null;

  const yoyRate =
    prevYearObj && prevYearObj.pm25Avg > 0 && currentYearPM25 > 0
      ? (((currentYearPM25 - prevYearObj.pm25Avg) / prevYearObj.pm25Avg) * 100).toFixed(1)
      : null;

  // 安全可靠的 Blob CSV 导出（支持大文件、特殊字符与防 Excel 公式注入转义）
  const handleExportCSV = () => {
    const csvCell = (val: unknown) => {
      const str = String(val ?? '--');
      const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
      return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    const rows = [
      '日期,AQI,质量等级,首要污染物,PM2.5(ug/m3),PM10(ug/m3),O3(ug/m3),NO2(ug/m3),SO2(ug/m3),CO(mg/m3)',
      ...calendarData.map((row) => {
        const primary = row.aqi <= 50 ? '无' : (row.primaryPollutantName || row.primaryPollutant || 'PM2.5');
        return [
          csvCell(row.date),
          row.aqi,
          csvCell(row.level),
          csvCell(primary),
          row.pm25 ?? '',
          row.pm10 ?? '',
          row.o3 ?? '',
          row.no2 ?? '',
          row.so2 ?? '',
          row.co ?? '',
        ].join(',');
      }),
    ];

    const blob = new Blob(['\uFEFF' + rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${city.nameZh}_${selectedYear}_空气质量历史统计_${standard}${onlyPm25 ? '_仅PM2.5' : ''}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      {/* 顶部控制栏 */}
      <div className="glass-panel rounded-2xl p-4 sm:p-5 flex flex-col md:flex-row items-stretch md:items-center justify-between gap-4">
        <div className="flex items-center space-x-2 shrink-0">
          <History className="w-5 h-5 text-sky-600" />
          <h1 className="text-lg font-bold text-slate-900 tracking-tight">空气质量历史数据</h1>
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 sm:gap-2.5 text-xs flex-1 md:max-w-3xl justify-end">
          <CitySearchAutocomplete
            selectedCity={city}
            loading={!cityAligned}
            onSelectCity={(newCity) => {
              setSelectedCityId(newCity.id);
              setActiveCityId(newCity.id);
            }}
            placeholder={`搜索国内 ${DOMESTIC_CITY_COUNT} 城市或全球 ${GLOBAL_CITY_COUNT} 城市历史数据 (如: 成都 / 北京 / Tokyo)...`}
            className="w-full sm:flex-1"
            filterCity={(c) => !summaryReady || hasCityHistory(c.id)}
          />

          <div className="grid grid-cols-2 sm:flex items-center gap-2 sm:gap-2.5 shrink-0">
            <select
              value={selectedYear}
              onChange={(e) => {
                userPinnedYearRef.current = true;
                setSelectedYear(Number(e.target.value));
              }}
              aria-label="选择统计年份"
              className="w-full sm:w-auto min-w-[104px] px-3 sm:px-3.5 py-2 sm:py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-slate-900 font-semibold focus:outline-none focus:border-sky-500 shadow-sm shrink-0 cursor-pointer hover:bg-slate-100 transition-colors"
            >
              {(availableYears.length > 0 ? availableYears : [selectedYear]).map((y) => (
                <option key={y} value={y}>
                  {y} 年度
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={handleExportCSV}
              disabled={calendarData.length === 0}
              className="w-full sm:w-auto flex items-center justify-center space-x-1.5 px-3 sm:px-3.5 py-2 sm:py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white font-semibold transition-colors shrink-0 shadow-sm cursor-pointer"
              title="导出为 CSV 电子表格"
            >
              <Download className="w-3.5 h-3.5" />
              <span>导出 CSV</span>
            </button>
          </div>
        </div>
      </div>

      {/* 年度总体成就 Scorecard：移动端 2×2 紧凑矩阵，桌面端 4 列平铺，信息双端 100% 一致 */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-4">
        <div className="glass-panel rounded-2xl p-3 sm:p-4 lg:p-5 flex flex-col justify-between lg:flex-row lg:items-center">
          <div className="flex-1 min-w-0 lg:pr-3">
            <div className="flex items-center justify-between gap-1.5">
              <p className="text-[11px] sm:text-xs text-slate-500 font-medium leading-tight">年度综合等效 AQI</p>
              <Gauge className="w-4 h-4 shrink-0 lg:hidden" style={{ color: `${avgEvaluation.color}70` }} />
            </div>
            <div className="flex items-baseline flex-wrap gap-x-1.5 gap-y-1 mt-1.5 min-h-[28px] sm:min-h-[32px]">
              {!mounted || !summaryReady ? (
                <span className="h-7 w-16 sm:w-20 bg-slate-200/70 rounded-md animate-pulse inline-block" />
              ) : (
                <>
                  <span className="text-2xl sm:text-3xl font-black leading-none" style={{ color: avgEvaluation.color }}>
                    {avgAQI}
                  </span>
                  <span
                    className="text-[10px] sm:text-[11px] px-1.5 sm:px-2 py-0.5 rounded-md font-bold shrink-0"
                    style={{ backgroundColor: `${avgEvaluation.color}18`, color: avgEvaluation.color }}
                  >
                    {avgEvaluation.level}
                  </span>
                </>
              )}
            </div>
            <p className="text-[11px] sm:text-xs text-slate-400 mt-1.5 leading-snug">
              {!mounted || !summaryReady ? (
                <span className="h-3.5 w-24 sm:w-28 bg-slate-100 rounded animate-pulse inline-block" />
              ) : onlyPm25 ? (
                '基于年均 PM2.5 浓度折算'
              ) : (
                '全年在册日均实测均值'
              )}
            </p>
          </div>
          <Gauge className="hidden lg:block w-8 h-8 shrink-0" style={{ color: `${avgEvaluation.color}50` }} />
        </div>

        <div className="glass-panel rounded-2xl p-3 sm:p-4 lg:p-5 flex flex-col justify-between lg:flex-row lg:items-center">
          <div className="flex-1 min-w-0 lg:pr-3">
            <div className="flex items-center justify-between gap-1.5">
              <p className="text-[11px] sm:text-xs text-slate-500 font-medium leading-tight">优良天数比例</p>
              <CheckCircle2 className="w-4 h-4 text-emerald-500/45 shrink-0 lg:hidden" />
            </div>
            <div className="flex items-baseline space-x-2 mt-1.5 min-h-[28px] sm:min-h-[32px]">
              {!mounted || !summaryReady ? (
                <span className="h-7 w-14 sm:w-16 bg-slate-200/70 rounded-md animate-pulse inline-block" />
              ) : (
                <span className="text-2xl sm:text-3xl font-black leading-none text-emerald-600">{compliantRatio}%</span>
              )}
            </div>
            <p className="text-[11px] sm:text-xs text-slate-500 mt-1.5 leading-snug">
              {!mounted || !summaryReady ? (
                <span className="h-3.5 w-24 sm:w-28 bg-slate-100 rounded animate-pulse inline-block" />
              ) : (
                `共 ${compliantDaysCount} 天达标 / 实测 ${validTotalDays} 天`
              )}
            </p>
          </div>
          <CheckCircle2 className="hidden lg:block w-8 h-8 text-emerald-500/20 shrink-0" />
        </div>

        <div className="glass-panel rounded-2xl p-3 sm:p-4 lg:p-5 flex flex-col justify-between lg:flex-row lg:items-center">
          <div className="flex-1 min-w-0 lg:pr-3">
            <div className="flex items-center justify-between gap-1.5">
              <p className="text-[11px] sm:text-xs text-slate-500 font-medium leading-tight">超标污染天数</p>
              <AlertCircle className="w-4 h-4 text-rose-500/45 shrink-0 lg:hidden" />
            </div>
            <div className="flex items-baseline space-x-2 mt-1.5 min-h-[28px] sm:min-h-[32px]">
              {!mounted || !summaryReady ? (
                <span className="h-7 w-14 sm:w-16 bg-slate-200/70 rounded-md animate-pulse inline-block" />
              ) : (
                <span className="text-2xl sm:text-3xl font-black leading-none text-rose-600">{pollutedDaysCount} 天</span>
              )}
            </div>
            <p className="text-[11px] sm:text-xs text-slate-500 mt-1.5 leading-snug">
              {!mounted || !summaryReady ? (
                <span className="h-3.5 w-20 sm:w-24 bg-slate-100 rounded animate-pulse inline-block" />
              ) : (
                `超标占比 ${validTotalDays > 0 ? ((pollutedDaysCount / validTotalDays) * 100).toFixed(1) : 0}%`
              )}
            </p>
          </div>
          <AlertCircle className="hidden lg:block w-8 h-8 text-rose-500/20 shrink-0" />
        </div>

        <div className="glass-panel rounded-2xl p-3 sm:p-4 lg:p-5 flex flex-col justify-between lg:flex-row lg:items-center">
          <div className="flex-1 min-w-0 lg:pr-3">
            <div className="flex items-center justify-between gap-1.5">
              <p className="text-[11px] sm:text-xs text-slate-500 font-medium leading-tight">
                {isBaselineYear ? '基准年份' : `较基准年变化 ${firstYearObj ? `(较 ${firstYearObj.year})` : ''}`}
              </p>
              {isBaselineYear ? (
                <Gauge className="w-4 h-4 text-slate-400/50 shrink-0 lg:hidden" />
              ) : Number(baselineRate ?? 0) <= 0 ? (
                <TrendingDown className="w-4 h-4 text-sky-500/55 shrink-0 lg:hidden" />
              ) : (
                <TrendingUp className="w-4 h-4 text-rose-500/55 shrink-0 lg:hidden" />
              )}
            </div>
            <div className="flex items-baseline space-x-2 mt-1.5 min-h-[28px] sm:min-h-[32px]">
              {!mounted || !summaryReady ? (
                <span className="h-7 w-14 sm:w-16 bg-slate-200/70 rounded-md animate-pulse inline-block" />
              ) : isBaselineYear ? (
                <span className="text-xl sm:text-2xl md:text-3xl font-black leading-none text-slate-700">基准首年</span>
              ) : baselineRate !== null ? (
                <span
                  className={`text-2xl sm:text-3xl font-black leading-none ${
                    Number(baselineRate) <= 0 ? 'text-sky-600' : 'text-rose-600'
                  }`}
                >
                  {Number(baselineRate) > 0 ? `+${baselineRate}%` : `${baselineRate}%`}
                </span>
              ) : (
                <span className="text-2xl sm:text-3xl font-black leading-none text-slate-400">--</span>
              )}
            </div>
            <p className="text-[11px] sm:text-xs text-slate-500 mt-1.5 leading-snug">
              {!mounted || !summaryReady ? (
                <span className="h-3.5 w-24 sm:w-28 bg-slate-100 rounded animate-pulse inline-block" />
              ) : isBaselineYear ? (
                `起始首年 PM2.5: ${firstYearPM25} μg/m³`
              ) : firstYearObj && currentYearPM25 > 0 ? (
                <span className="inline-flex flex-wrap items-baseline gap-x-1">
                  <span className="whitespace-nowrap">
                    {firstYearPM25} → {currentYearPM25} μg/m³
                  </span>
                  {yoyRate !== null && (
                    <span className="text-slate-400 font-normal whitespace-nowrap">
                      (环比{Number(yoyRate) > 0 ? `+${yoyRate}` : yoyRate}%)
                    </span>
                  )}
                </span>
              ) : (
                'PM2.5 年际变化'
              )}
            </p>
          </div>
          {isBaselineYear ? (
            <Gauge className="hidden lg:block w-8 h-8 text-slate-400/20 shrink-0" />
          ) : Number(baselineRate ?? 0) <= 0 ? (
            <TrendingDown className="hidden lg:block w-8 h-8 text-sky-500/20 shrink-0" />
          ) : (
            <TrendingUp className="hidden lg:block w-8 h-8 text-rose-500/20 shrink-0" />
          )}
        </div>
      </div>

      {/* 核心图表 1: 365 天时间机器日历热力图 */}
      <section className="glass-panel rounded-2xl p-4 sm:p-5">
        <CalendarHeatmap
          data={calendarData}
          year={selectedYear}
          standard={standard}
          onlyPm25={onlyPm25}
          cityName={city.nameZh}
          loadingDaily={loadingDaily || !summaryReady}
          availableYears={availableYears}
        />
      </section>

      {/* 核心图表 2: 12 个月季节污染律动 */}
      <section className="glass-panel rounded-2xl p-4 sm:p-5">
        <SeasonalChart
          monthlySelectedYear={monthlySelectedYear}
          monthlyAllYears={monthlyAllYears}
          selectedYear={selectedYear}
          cityName={city.nameZh}
          loading={loadingDaily || !summaryReady}
        />
      </section>

      {/* 核心图表 3: 长期治理改善折线与优良率柱状图 */}
      <section className="glass-panel rounded-2xl p-4 sm:p-5">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm sm:text-base font-bold text-slate-900 flex items-center space-x-2">
            <TrendingDown className="w-4 h-4 text-emerald-600" />
            <span>
              {annualTrends.length > 0
                ? `${annualTrends[0].year} ~ ${annualTrends[annualTrends.length - 1].year} 年际长期趋势`
                : '年际趋势'}
            </span>
          </h3>
        </div>
        {annualTrends.length > 0 ? (
          <AnnualTrendChart data={annualTrends} cityName={city.nameZh} standard={standard} onlyPm25={onlyPm25} />
        ) : (
          <div className="h-64 flex items-center justify-center text-slate-400 text-sm">
            {!summaryReady ? '正在加载年度历史统计...' : '暂无该城市的长期年度实测记录'}
          </div>
        )}
      </section>
    </div>
  );
}

export default function HistoryPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-[60vh] flex flex-col items-center justify-center space-y-3">
          <Loader2 className="w-8 h-8 animate-spin text-sky-600" />
          <p className="text-xs text-slate-500 font-medium">正在加载空气质量历史数据...</p>
        </div>
      }
    >
      <HistoryPageContent />
    </Suspense>
  );
}
