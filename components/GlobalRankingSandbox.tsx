'use client';

import React, { useState, useMemo, useRef, useEffect } from 'react';
import { useStandard } from './StandardContext';
import {
  getAllCitiesRanking,
  getAllCountriesRanking,
  getAllAvailableHistoryYears,
  isHistorySummaryLoaded,
  loadHistorySummary,
} from '@/lib/services/history-data';
import { PaginationJumper } from './PaginationJumper';
import {
  CityRankingMobileCards,
  CountryRankingMobileCards,
} from './GlobalRankingMobileCards';
import { COUNTRIES_META } from '@/lib/constants/countries';
import { getCNEvaluation, getUSEvaluation } from '@/lib/aqi-calculator';
import {
  Trophy,
  Globe,
  Search,
  ArrowUp,
  ArrowDown,
  ArrowUpDown,
  ArrowUpNarrowWide,
  ArrowDownWideNarrow,
  RotateCcw,
  TrendingDown,
  TrendingUp,
  Plus,
  Check,
  Building2,
  Calendar,
  X,
  Users,
} from 'lucide-react';
import {
  formatPopulation,
  POPULATION_THRESHOLDS,
  type PopulationTier,
  TOTAL_CITY_COUNT,
  DOMESTIC_CITY_COUNT,
  GLOBAL_CITY_COUNT,
} from '@/lib/constants/cities';
import Link from 'next/link';
import { useRouter } from 'next/navigation';

interface GlobalRankingSandboxProps {
  selectedCityIds: string[];
  onToggleCity: (cityId: string) => void;
  onAddCity: (cityId: string) => void;
}

type TabType = 'cities' | 'countries';
type GeoScope = 'all' | 'domestic' | 'international';
type SortMetric = 'aqi' | 'pm25' | 'pm10' | 'goodRatio' | 'heavyDays' | 'improved';
type SortOrder = 'asc' | 'desc';
export type { PopulationTier };

export function GlobalRankingSandbox({
  selectedCityIds,
  onToggleCity,
  onAddCity,
}: GlobalRankingSandboxProps) {
  const { standard, onlyPm25, mounted } = useStandard();
  const router = useRouter();
  const [summaryReady, setSummaryReady] = useState(() => isHistorySummaryLoaded());

  useEffect(() => {
    if (!isHistorySummaryLoaded()) {
      loadHistorySummary().then(() => setSummaryReady(true));
    }
  }, []);

  // 当前主 Tab: 城市榜单 vs 国家榜单
  const [activeTab, setActiveTab] = useState<TabType>('cities');

  // 筛选与控制参数
  const [selectedYear, setSelectedYear] = useState<number>(2025);
  const [geoScope, setGeoScope] = useState<GeoScope>('all');
  const [selectedCountry, setSelectedCountry] = useState<string>('ALL');
  const [populationTier, setPopulationTier] = useState<PopulationTier>('all');
  const [sortMetric, setSortMetric] = useState<SortMetric>('aqi');
  const [sortOrder, setSortOrder] = useState<SortOrder>('asc');

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isSearchPreviewOpen, setIsSearchPreviewOpen] = useState<boolean>(false);
  const searchContainerRef = useRef<HTMLDivElement>(null);

  // 分页状态
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(15);

  // 点击外部自动关闭搜索即时下拉面板
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (searchContainerRef.current && !searchContainerRef.current.contains(e.target as Node)) {
        setIsSearchPreviewOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // 1. 获取基础数据（等待 history_summary.json 按需异步加载完毕后即时派生）
  const availableYears = useMemo(
    () => (summaryReady ? getAllAvailableHistoryYears() : [2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019]),
    [summaryReady]
  );

  const rawCities = useMemo(() => {
    if (!summaryReady) return [];
    return getAllCitiesRanking(selectedYear, standard, onlyPm25);
  }, [selectedYear, standard, onlyPm25, summaryReady]);

  const rawCountries = useMemo(() => {
    if (!summaryReady) return [];
    return getAllCountriesRanking(selectedYear, standard, onlyPm25);
  }, [selectedYear, standard, onlyPm25, summaryReady]);

  // 2. 统计并收集可选国家列表（随当前地理范围联动，按纳入城市数量排序）
  const countryOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of rawCities) {
      if (geoScope === 'domestic' && !c.isDomestic) continue;
      if (geoScope === 'international' && c.isDomestic) continue;
      counts.set(c.country, (counts.get(c.country) || 0) + 1);
    }
    const arr = Array.from(counts.entries()).map(([code, count]) => {
      const meta = COUNTRIES_META[code] || { nameZh: code, flag: '🌐' };
      return {
        code,
        nameZh: meta.nameZh,
        flag: meta.flag,
        count,
      };
    });
    // 中国与美国排前列，其余按城市数量降序
    return arr.sort((a, b) => {
      if (a.code === 'CN') return -1;
      if (b.code === 'CN') return 1;
      return b.count - a.count;
    });
  }, [rawCities, geoScope]);

  // 3. 基础范围过滤与全量客观排序（在关键词搜索前确立真实权威排名）
  const sortedCitiesWithRank = useMemo(() => {
    let list = [...rawCities];

    // 地理范围过滤
    if (geoScope === 'domestic') {
      list = list.filter((c) => c.isDomestic);
    } else if (geoScope === 'international') {
      list = list.filter((c) => !c.isDomestic);
    }

    // 特定国家单选过滤
    if (selectedCountry !== 'ALL') {
      list = list.filter((c) => c.country === selectedCountry);
    }

    // 常住人口规模过滤（仅在城市榜有效）
    const popThreshold = POPULATION_THRESHOLDS[populationTier];
    if (popThreshold > 0) {
      list = list.filter((c) => (c.population ?? 0) >= popThreshold);
    }

    // 权威排序逻辑（缺失值无论正序/逆序一律沉底，绝不冒充极值排第 1）
    list.sort((a, b) => {
      if (sortMetric === 'improved') {
        const aMissing = a.improvementRate === null;
        const bMissing = b.improvementRate === null;
        if (aMissing !== bMissing) return aMissing ? 1 : -1;
        if (aMissing && bMissing) return 0;
        const diff = (a.improvementRate as number) - (b.improvementRate as number);
        return sortOrder === 'asc' ? diff : -diff;
      }
      if (sortMetric === 'pm10') {
        const aMissing = !(a.pm10Avg > 0);
        const bMissing = !(b.pm10Avg > 0);
        if (aMissing !== bMissing) return aMissing ? 1 : -1;
        if (aMissing && bMissing) return 0;
        const diff = a.pm10Avg - b.pm10Avg;
        return sortOrder === 'asc' ? diff : -diff;
      }

      let diff = 0;
      if (sortMetric === 'pm25') {
        diff = a.pm25Avg - b.pm25Avg;
      } else if (sortMetric === 'goodRatio') {
        diff = b.goodDaysRatio - a.goodDaysRatio; // 优良率默认高者在前
      } else if (sortMetric === 'heavyDays') {
        diff = a.heavyPollutionDays - b.heavyPollutionDays;
      } else {
        // 'aqi'
        diff = a.aqiAvg - b.aqiAvg;
      }

      return sortOrder === 'asc' ? diff : -diff;
    });

    // 赋予每座城市在当前全量榜单中的客观权威名次 (1 ~ N)
    return list.map((item, index) => ({
      ...item,
      rank: index + 1,
    }));
  }, [rawCities, geoScope, selectedCountry, populationTier, sortMetric, sortOrder]);

  // 4. 应用关键词搜索过滤城市（保留城市既有权威排名，不重置为1）
  const filteredCities = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return sortedCitiesWithRank;

    return sortedCitiesWithRank.filter(
      (c) =>
        c.nameZh.toLowerCase().includes(q) ||
        c.nameEn.toLowerCase().includes(q) ||
        c.countryZh.toLowerCase().includes(q) ||
        (c.province && c.province.toLowerCase().includes(q))
    );
  }, [sortedCitiesWithRank, searchQuery]);

  // 5. 排序国家榜单并确立全量客观权威排名
  const sortedCountriesWithRank = useMemo(() => {
    let list = [...rawCountries];

    // 严禁展示无实测数据或 AQI <= 0 的国家
    list = list.filter((c) => c.aqiAvg > 0 && (!onlyPm25 || (c.pm25Avg !== undefined && c.pm25Avg > 0)));

    list.sort((a, b) => {
      if (sortMetric === 'pm10') {
        const aMissing = !(a.pm10Avg > 0);
        const bMissing = !(b.pm10Avg > 0);
        if (aMissing !== bMissing) return aMissing ? 1 : -1;
        if (aMissing && bMissing) return 0;
        const diff = a.pm10Avg - b.pm10Avg;
        return sortOrder === 'asc' ? diff : -diff;
      }
      let diff = 0;
      if (sortMetric === 'pm25') {
        diff = a.pm25Avg - b.pm25Avg;
      } else if (sortMetric === 'goodRatio') {
        diff = b.goodDaysRatioAvg - a.goodDaysRatioAvg;
      } else {
        // 'aqi'
        diff = a.aqiAvg - b.aqiAvg;
      }

      return sortOrder === 'asc' ? diff : -diff;
    });

    return list.map((cItem, index) => ({
      ...cItem,
      rank: index + 1,
    }));
  }, [rawCountries, sortMetric, sortOrder, onlyPm25]);

  // 6. 关键词搜索过滤国家榜单（保留国家既有权威排名）
  const filteredCountries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return sortedCountriesWithRank;

    return sortedCountriesWithRank.filter(
      (c) =>
        c.nameZh.toLowerCase().includes(q) ||
        c.nameEn.toLowerCase().includes(q) ||
        c.countryCode.toLowerCase().includes(q)
    );
  }, [sortedCountriesWithRank, searchQuery]);

  // 分页计算
  const totalItems = activeTab === 'cities' ? filteredCities.length : filteredCountries.length;
  const totalPages = Math.ceil(totalItems / pageSize) || 1;
  const paginatedCities = useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return filteredCities.slice(start, start + pageSize);
  }, [filteredCities, currentPage, pageSize]);

  const paginatedCountries = useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return filteredCountries.slice(start, start + pageSize);
  }, [filteredCountries, currentPage, pageSize]);

  // 切换筛选时自动重置回第 1 页
  const handleFilterChange = () => {
    setCurrentPage(1);
  };

  // 切换城市/国家 Tab 时同步清理指标
  const handleTabSwitch = (tab: TabType) => {
    setActiveTab(tab);
    if (tab === 'countries' && (sortMetric === 'heavyDays' || sortMetric === 'improved')) {
      setSortMetric('aqi');
      setSortOrder('asc');
    }
    handleFilterChange();
  };

  // 点击排序指标：若再次点击当前指标则翻转顺序（正序/逆序），若点击新指标则激活新指标
  const handleSortMetricClick = (metric: SortMetric) => {
    if (sortMetric === metric) {
      setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortMetric(metric);
      setSortOrder('asc');
    }
    handleFilterChange();
  };

  const sortOptions = useMemo<Array<{ key: SortMetric; label: string }>>(
    () =>
      activeTab === 'cities'
        ? [
            { key: 'aqi', label: onlyPm25 ? 'PM2.5 AQI' : '综合 AQI' },
            { key: 'pm25', label: 'PM2.5 均值' },
            { key: 'pm10', label: 'PM10 均值' },
            { key: 'goodRatio', label: '达标优良率' },
            { key: 'heavyDays', label: '重污染天数' },
            { key: 'improved', label: '治理改善' },
          ]
        : [
            { key: 'aqi', label: onlyPm25 ? '全国 PM2.5 AQI' : '全国综合 AQI' },
            { key: 'pm25', label: 'PM2.5 均值' },
            { key: 'pm10', label: 'PM10 均值' },
            { key: 'goodRatio', label: '平均优良率' },
          ],
    [activeTab, onlyPm25]
  );

  const hasActiveFilters =
    (activeTab === 'cities' &&
      (geoScope !== 'all' || selectedCountry !== 'ALL' || populationTier !== 'all')) ||
    searchQuery.trim().length > 0 ||
    sortMetric !== 'aqi' ||
    sortOrder !== 'asc';

  const handleResetAllFilters = () => {
    setGeoScope('all');
    setSelectedCountry('ALL');
    setPopulationTier('all');
    setSearchQuery('');
    setIsSearchPreviewOpen(false);
    setSortMetric('aqi');
    setSortOrder('asc');
    setCurrentPage(1);
  };

  const renderSortableTh = (metric: SortMetric, label: string, minWidthClass: string) => {
    const isActive = sortMetric === metric;
    return (
      <th className={`py-3 px-2.5 ${minWidthClass} whitespace-nowrap`}>
        <button
          type="button"
          onClick={() => handleSortMetricClick(metric)}
          className={`inline-flex items-center space-x-1 font-bold uppercase tracking-wider transition-colors cursor-pointer group ${
            isActive ? 'text-sky-700' : 'text-slate-600 hover:text-slate-900'
          }`}
          title={
            isActive
              ? `当前按【${label}】${sortOrder === 'asc' ? '优→差' : '差→优'}排序，点击切换方向`
              : `点击按【${label}】排序`
          }
        >
          <span>{label}</span>
          {isActive ? (
            sortOrder === 'asc' ? (
              <ArrowUp className="w-3.5 h-3.5 text-sky-600 stroke-[2.5] shrink-0" />
            ) : (
              <ArrowDown className="w-3.5 h-3.5 text-rose-500 stroke-[2.5] shrink-0" />
            )
          ) : (
            <ArrowUpDown className="w-3 h-3 text-slate-300 group-hover:text-slate-500 transition-colors shrink-0" />
          )}
        </button>
      </th>
    );
  };

  // 统一规范的排名展示（移除前三名特殊的金银铜与奖牌 Emoji 表示）
  const renderRankBadge = (rank: number) => {
    return (
      <span className="inline-flex items-center justify-center min-w-[28px] h-6 px-1.5 rounded-md bg-slate-100 text-slate-700 font-bold text-xs sm:text-[13px] tabular-nums border border-slate-200/80">
        {rank}
      </span>
    );
  };

  // AQI 等级标签
  const renderAqiLevelTag = (aqi: number) => {
    const evalResult = standard === 'CN' ? getCNEvaluation(aqi) : getUSEvaluation(aqi);
    let colorClass = 'bg-emerald-50 text-emerald-700 border-emerald-200';

    if (aqi <= 50) {
      colorClass = 'bg-emerald-50 text-emerald-700 border-emerald-200';
    } else if (aqi <= 100) {
      colorClass = 'bg-amber-50 text-amber-700 border-amber-200';
    } else if (aqi <= 150) {
      colorClass = 'bg-orange-50 text-orange-700 border-orange-200';
    } else if (aqi <= 200) {
      colorClass = 'bg-rose-50 text-rose-700 border-rose-200';
    } else if (aqi <= 300) {
      colorClass = 'bg-purple-50 text-purple-700 border-purple-200';
    } else {
      colorClass = 'bg-rose-950/10 text-rose-900 border-rose-300';
    }

    return (
      <span className={`px-2 py-0.5 rounded-md text-xs font-bold border ${colorClass}`}>
        {evalResult.level}
      </span>
    );
  };

  const pageSizeSelect = (
    <select
      value={pageSize}
      onChange={(e) => {
        setPageSize(Number(e.target.value));
        setCurrentPage(1);
      }}
      aria-label="设置每页显示条数"
      title="设置每页显示条数"
      className="h-8 px-2.5 rounded-xl bg-slate-50 hover:bg-slate-100 border border-slate-200 text-xs text-slate-700 font-semibold focus:outline-none focus:border-sky-500 shadow-2xs cursor-pointer whitespace-nowrap transition-colors"
    >
      <option value={10}>10条/页</option>
      <option value={15}>15条/页</option>
      <option value={30}>30条/页</option>
      <option value={50}>50条/页</option>
    </select>
  );

  return (
    <div className="glass-panel rounded-2xl p-3 sm:p-5 space-y-3.5">
      {/* 头部标题与主 Tab 切换 */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-2.5 border-b border-slate-100 pb-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center space-x-2 min-w-0">
            <Trophy className="w-5 h-5 text-amber-500 shrink-0" />
            <h2 className="text-base sm:text-lg font-bold text-slate-900 flex items-center flex-wrap gap-1.5">
              <span>全球空气质量排行榜</span>
              {onlyPm25 && (
                <span className="text-xs px-2.5 py-0.5 rounded-full bg-sky-100 text-sky-700 font-bold border border-sky-200/80">
                  仅看 PM2.5
                </span>
              )}
            </h2>
          </div>
          {/* 移动端每页条数放在标题行右侧，与日历榜/实时榜保持一致 */}
          <div className="md:hidden shrink-0">{pageSizeSelect}</div>
        </div>

        {/* 城市榜 vs 国家榜 切换器 + 桌面端每页条数 */}
        <div className="flex items-center gap-2">
          <div className="w-full sm:w-auto grid grid-cols-2 sm:flex sm:items-center bg-slate-100/80 p-1 rounded-xl border border-slate-200/60">
          <button
            onClick={() => handleTabSwitch('cities')}
            className={`flex items-center justify-center space-x-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
              activeTab === 'cities'
                ? 'bg-white text-sky-700 shadow-sm shadow-slate-200'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Building2 className="w-3.5 h-3.5 shrink-0" />
            <span className="sm:hidden whitespace-nowrap">城市榜 ({rawCities.length || TOTAL_CITY_COUNT})</span>
            <span className="hidden sm:inline whitespace-nowrap">城市榜 ({rawCities.length || TOTAL_CITY_COUNT}城)</span>
          </button>
          <button
            onClick={() => handleTabSwitch('countries')}
            className={`flex items-center justify-center space-x-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
              activeTab === 'countries'
                ? 'bg-white text-sky-700 shadow-sm shadow-slate-200'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Globe className="w-3.5 h-3.5 shrink-0" />
            <span className="sm:hidden whitespace-nowrap">国家榜 ({rawCountries.length || Object.keys(COUNTRIES_META).length})</span>
            <span className="hidden sm:inline whitespace-nowrap">国家/地区榜 ({rawCountries.length || Object.keys(COUNTRIES_META).length}国)</span>
          </button>
          </div>
          <div className="hidden md:block shrink-0">{pageSizeSelect}</div>
        </div>
      </div>

      {/* 综合多维筛选工具栏：桌面端单行精简（表头直点排序），移动端规整 2×2 网格含一体化排序图标切换 */}
      <div className="bg-slate-50/75 rounded-xl p-2.5 sm:p-3 border border-slate-200/70 text-xs">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2">
          {/* 左侧筛选条件组（桌面端纯筛选；移动端紧接年份嵌入排序控件，形成规整 2×2 网格） */}
          <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2 min-w-0">
            {/* 地理范围分段器（仅城市榜有效） */}
            {activeTab === 'cities' && (
              <div className="grid grid-cols-3 sm:inline-flex items-center h-8 bg-white rounded-lg p-0.5 border border-slate-200/90 shadow-2xs w-full sm:w-auto shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setGeoScope('all');
                    handleFilterChange();
                  }}
                  className={`h-full px-2 sm:px-2.5 rounded-md font-semibold transition-all text-center whitespace-nowrap cursor-pointer ${
                    geoScope === 'all'
                      ? 'bg-sky-600 text-white shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  全部全球
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setGeoScope('domestic');
                    if (selectedCountry !== 'ALL' && !['CN', 'HK', 'MO', 'TW'].includes(selectedCountry)) {
                      setSelectedCountry('ALL');
                    }
                    handleFilterChange();
                  }}
                  className={`h-full px-2 sm:px-2.5 rounded-md font-semibold transition-all text-center whitespace-nowrap cursor-pointer ${
                    geoScope === 'domestic'
                      ? 'bg-sky-600 text-white shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  国内 ({DOMESTIC_CITY_COUNT})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setGeoScope('international');
                    if (['CN', 'HK', 'MO', 'TW'].includes(selectedCountry)) {
                      setSelectedCountry('ALL');
                    }
                    handleFilterChange();
                  }}
                  className={`h-full px-2 sm:px-2.5 rounded-md font-semibold transition-all text-center whitespace-nowrap cursor-pointer ${
                    geoScope === 'international'
                      ? 'bg-sky-600 text-white shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  海外 ({GLOBAL_CITY_COUNT})
                </button>
              </div>
            )}

            {/* 国家 / 人口 / 年份 / 移动端排序等高下拉组 */}
            <div className="grid grid-cols-2 gap-2 sm:contents">
              {activeTab === 'cities' && (
                <div className="h-8 flex items-center space-x-1.5 bg-white px-2.5 rounded-lg border border-slate-200/90 shadow-2xs min-w-0">
                  <Globe className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <select
                    value={selectedCountry}
                    onChange={(e) => {
                      setSelectedCountry(e.target.value);
                      handleFilterChange();
                    }}
                    aria-label="筛选国家或地区"
                    className="bg-transparent font-semibold text-slate-700 focus:outline-none cursor-pointer min-w-0 w-full sm:w-auto truncate"
                  >
                    <option value="ALL">全部国家 / 地区 ({countryOptions.length || Object.keys(COUNTRIES_META).length}国)</option>
                    {countryOptions.map((co) => (
                      <option key={co.code} value={co.code}>
                        {co.code} · {co.nameZh} ({co.count}城)
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {activeTab === 'cities' && (
                <div className="h-8 flex items-center space-x-1.5 bg-white px-2.5 rounded-lg border border-slate-200/90 shadow-2xs min-w-0">
                  <Users className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <select
                    value={populationTier}
                    onChange={(e) => {
                      setPopulationTier(e.target.value as PopulationTier);
                      handleFilterChange();
                    }}
                    aria-label="筛选常住人口规模"
                    className="bg-transparent font-semibold text-slate-700 focus:outline-none cursor-pointer min-w-0 w-full sm:w-auto truncate"
                    title="按人口规模筛选（国内采用统计公报/普查市域常住人口，海外采用 GeoNames 官方库；核心区偏小的欧美日澳名城采用官方都会区口径）"
                  >
                    <option value="all">不限人口规模</option>
                    <option value="1000w">≥1000万 (超大都会)</option>
                    <option value="500w">≥500万 (特大城市)</option>
                    <option value="100w">≥100万 (重点都会)</option>
                    <option value="10w">≥10万 (中等城市)</option>
                  </select>
                </div>
              )}

              <div className="h-8 flex items-center space-x-1.5 bg-white px-2.5 rounded-lg border border-slate-200/90 shadow-2xs min-w-0 shrink-0">
                <Calendar className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <select
                  value={selectedYear}
                  onChange={(e) => {
                    setSelectedYear(Number(e.target.value));
                    handleFilterChange();
                  }}
                  aria-label="选择归档年份"
                  className="bg-transparent font-semibold text-slate-700 focus:outline-none cursor-pointer min-w-0 w-full sm:w-auto"
                >
                  {availableYears.map((y) => (
                    <option key={y} value={y}>
                      {y} 年度 {y === 2026 ? '(进行中)' : ''}
                    </option>
                  ))}
                </select>
              </div>

              {/* 仅在移动端/平板卡片视图 (< lg) 展示排序控件；点击左侧排序图标直接翻转正/逆序，零分割线阴影 */}
              <div className="lg:hidden h-8 flex items-center pr-2.5 bg-white rounded-lg border border-slate-200/90 shadow-2xs min-w-0">
                <button
                  type="button"
                  onClick={() => {
                    setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
                    handleFilterChange();
                  }}
                  className={`h-full pl-2.5 pr-1.5 inline-flex items-center space-x-1 rounded-l-lg transition-colors cursor-pointer shrink-0 ${
                    sortOrder === 'asc'
                      ? 'text-sky-600 hover:bg-sky-50/70'
                      : 'text-rose-600 hover:bg-rose-50/70'
                  }`}
                  title={
                    sortOrder === 'asc'
                      ? '当前按最好在前排序，点击切换为最差在前'
                      : '当前按最差在前排序，点击切换为最好在前'
                  }
                  aria-label={sortOrder === 'asc' ? '当前正序，点击切换逆序' : '当前逆序，点击切换正序'}
                >
                  {sortOrder === 'asc' ? (
                    <ArrowUpNarrowWide className="w-3.5 h-3.5 stroke-[2.2]" />
                  ) : (
                    <ArrowDownWideNarrow className="w-3.5 h-3.5 stroke-[2.2]" />
                  )}
                </button>
                <select
                  value={sortMetric}
                  onChange={(e) => {
                    setSortMetric(e.target.value as SortMetric);
                    setSortOrder('asc');
                    handleFilterChange();
                  }}
                  aria-label="选择排序指标"
                  className="h-full bg-transparent font-semibold text-slate-800 focus:outline-none cursor-pointer min-w-0 w-full truncate"
                >
                  {sortOptions.map((opt) => (
                    <option key={opt.key} value={opt.key}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {/* 右侧即时搜索框 + 条件激活时按需显现的紧凑重置按钮 */}
          <div className="flex items-center gap-2 w-full lg:w-auto shrink-0">
            <div ref={searchContainerRef} className="relative flex-1 lg:w-64 xl:w-72 min-w-0">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onFocus={() => {
                  if (searchQuery.trim()) setIsSearchPreviewOpen(true);
                }}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setIsSearchPreviewOpen(true);
                  handleFilterChange();
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setIsSearchPreviewOpen(false);
                }}
                placeholder={
                  activeTab === 'cities'
                    ? geoScope === 'domestic'
                      ? `搜索国内 ${DOMESTIC_CITY_COUNT} 城查排名...`
                      : geoScope === 'international'
                      ? `搜索海外 ${GLOBAL_CITY_COUNT} 城查排名...`
                      : `搜索全球 ${TOTAL_CITY_COUNT} 城查排名...`
                    : '搜索国家名称 / 代码 (如: 中国 / CN)...'
                }
                className="w-full h-8 pl-8 pr-8 bg-white border border-slate-200/90 rounded-lg text-slate-800 focus:outline-none focus:border-sky-500 focus:ring-2 focus:ring-sky-500/10 placeholder:text-slate-400 text-xs shadow-2xs"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setIsSearchPreviewOpen(false);
                    handleFilterChange();
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-600 rounded-full cursor-pointer"
                  title="清空搜索"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}

              {/* 即时搜索智能预览卡片面板（桌面端右对齐防溢出右视口边缘） */}
              {isSearchPreviewOpen && searchQuery.trim() && (
                <div className="absolute left-0 right-0 sm:left-auto sm:right-0 sm:w-[420px] max-w-[calc(100vw-2rem)] top-full mt-1.5 z-50 bg-white rounded-xl border border-slate-200/90 shadow-2xl overflow-hidden">
                  <div className="px-3 py-1.5 bg-slate-50 border-b border-slate-100 flex items-center justify-between text-[11px] text-slate-500">
                    <span>
                      找到 <b className="text-slate-900">{totalItems}</b> 个符合条件的{activeTab === 'cities' ? '城市' : '国家/地区'}
                    </span>
                    <span className="text-[10px] text-slate-400">点击直达定位</span>
                  </div>

                  <div className="max-h-72 overflow-y-auto divide-y divide-slate-100">
                    {activeTab === 'cities' ? (
                      filteredCities.slice(0, 6).length > 0 ? (
                        filteredCities.slice(0, 6).map((c) => (
                          <div
                            key={c.id}
                            onClick={() => {
                              setSearchQuery(c.nameZh);
                              setIsSearchPreviewOpen(false);
                            }}
                            className="px-3 py-2 flex items-center justify-between hover:bg-sky-50/70 cursor-pointer transition-colors group"
                          >
                            <div className="flex items-center space-x-2 min-w-0">
                              <span className="min-w-[28px] h-5 px-1 flex items-center justify-center shrink-0 rounded bg-slate-100 text-slate-700 font-bold text-[11px] border border-slate-200 tabular-nums">
                                #{c.rank}
                              </span>
                              <span className="px-1.5 py-0.5 flex items-center justify-center shrink-0 rounded bg-slate-100 text-slate-700 text-[10px] font-semibold border border-slate-200/90 select-none">
                                {c.countryZh}
                              </span>
                              <div className="min-w-0">
                                <div className="flex items-center space-x-1">
                                  <span className="font-bold text-xs text-slate-900 group-hover:text-sky-600 transition-colors truncate">
                                    {c.nameZh}
                                  </span>
                                  <span className="text-[10px] text-slate-400 font-mono truncate">
                                    ({c.nameEn})
                                  </span>
                                  {c.population ? (
                                    <span className="text-[10px] text-slate-400 truncate">
                                      · {formatPopulation(c.population)}
                                    </span>
                                  ) : null}
                                </div>
                                {!c.isDomestic && c.country !== 'CN' && c.province && (
                                  <div className="text-[10px] text-slate-500 truncate">
                                    {c.province}
                                  </div>
                                )}
                              </div>
                            </div>

                            <div className="flex items-center space-x-2 shrink-0">
                              <div className="text-right">
                                <div className="text-xs font-black text-slate-900">AQI {c.aqiAvg}</div>
                                <div className="text-[10px] text-slate-400">PM2.5 {c.pm25Avg}</div>
                              </div>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onToggleCity(c.id);
                                }}
                                className={`p-1 rounded-md text-xs transition-colors cursor-pointer ${
                                  selectedCityIds.includes(c.id)
                                    ? 'bg-sky-100 text-sky-700'
                                    : 'bg-slate-100 text-slate-600 hover:bg-sky-50 hover:text-sky-600'
                                }`}
                                title={selectedCityIds.includes(c.id) ? '已选对比，点击移出' : '加入对比'}
                              >
                                {selectedCityIds.includes(c.id) ? (
                                  <Check className="w-3.5 h-3.5 text-sky-600" />
                                ) : (
                                  <Plus className="w-3.5 h-3.5" />
                                )}
                              </button>
                            </div>
                          </div>
                        ))
                      ) : (
                        <div className="py-4 text-center text-xs text-slate-400">无匹配城市</div>
                      )
                    ) : (
                      filteredCountries.slice(0, 6).length > 0 ? (
                        filteredCountries.slice(0, 6).map((co) => (
                          <div
                            key={co.countryCode}
                            onClick={() => {
                              setSearchQuery(co.nameZh);
                              setIsSearchPreviewOpen(false);
                            }}
                            className="px-3 py-2 flex items-center justify-between hover:bg-sky-50/70 cursor-pointer transition-colors group"
                          >
                            <div className="flex items-center space-x-2 min-w-0">
                              <span className="min-w-[28px] h-5 px-1 flex items-center justify-center shrink-0 rounded bg-slate-100 text-slate-700 font-bold text-[11px] border border-slate-200 tabular-nums">
                                #{co.rank}
                              </span>
                              <span className="text-base flex items-center justify-center shrink-0 select-none">
                                {co.flag}
                              </span>
                              <div>
                                <div className="font-bold text-xs text-slate-900 group-hover:text-sky-600 transition-colors">
                                  {co.nameZh} ({co.nameEn})
                                </div>
                                <div className="text-[10px] text-slate-500">
                                  纳入 {co.cityCount} 城 · 最好: {co.cleanestCity.nameZh}
                                </div>
                              </div>
                            </div>

                            <div className="text-right shrink-0">
                              <div className="text-xs font-black text-slate-900">AQI {co.aqiAvg}</div>
                              <div className="text-[10px] text-slate-400">PM2.5 {co.pm25Avg}</div>
                            </div>
                          </div>
                        ))
                      ) : (
                        <div className="py-4 text-center text-xs text-slate-400">无匹配国家</div>
                      )
                    )}
                  </div>
                </div>
              )}
            </div>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleResetAllFilters}
                title="重置全部筛选与排序"
                className="h-8 px-2.5 inline-flex items-center space-x-1 rounded-lg bg-white border border-slate-200/90 text-slate-600 hover:text-sky-600 hover:border-sky-300 font-semibold transition-colors cursor-pointer shrink-0 shadow-2xs"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>重置</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 榜单展示：移动端/平板采用双端字段 100% 一致的卡片视图（零横向滚动），桌面端呈现多维数据表格 */}
      {activeTab === 'cities' ? (
        <>
          <div className="lg:hidden">
            <CityRankingMobileCards
              loading={!mounted || !summaryReady}
              pageSize={pageSize}
              items={paginatedCities}
              onlyPm25={onlyPm25}
              sortMetric={sortMetric}
              selectedCityIds={selectedCityIds}
              geoScope={geoScope}
              searchQuery={searchQuery}
              onResetGeoScope={() => {
                setGeoScope('all');
                setSelectedCountry('ALL');
              }}
              onSelectCityHistory={(cityId, year) => router.push(`/history?city=${cityId}&year=${year}`)}
              onToggleCity={onToggleCity}
              renderRankBadge={renderRankBadge}
              renderAqiLevelTag={renderAqiLevelTag}
            />
          </div>
          <div className="hidden lg:block overflow-x-auto rounded-xl border border-slate-200/80 shadow-sm bg-white custom-scrollbar">
          <table className="w-full min-w-[740px] text-left text-sm text-slate-700">
            <thead className="bg-slate-50/90 text-xs font-bold text-slate-600 uppercase tracking-wider border-b border-slate-200">
              <tr>
                <th className="py-3 px-2.5 w-12 text-center whitespace-nowrap">排名</th>
                <th className="py-3 px-2.5 min-w-[155px] whitespace-nowrap">城市 / 国家</th>
                {renderSortableTh('aqi', onlyPm25 ? 'PM2.5 AQI' : '综合 AQI', 'min-w-[96px]')}
                {renderSortableTh('pm25', 'PM2.5 年均', 'min-w-[96px]')}
                {renderSortableTh('pm10', 'PM10 年均', 'min-w-[96px]')}
                {renderSortableTh('goodRatio', '优良达标率', 'min-w-[100px]')}
                {renderSortableTh('improved', '较基准改善', 'min-w-[110px]')}
                <th className="py-3 px-2.5 min-w-[80px] text-right whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {!mounted || !summaryReady ? (
                [...Array(pageSize)].map((_, i) => (
                  <tr key={i} className="animate-pulse">
                    <td className="py-3.5 px-3 text-center"><div className="h-6 w-6 bg-slate-100 rounded mx-auto" /></td>
                    <td className="py-3.5 px-3"><div className="h-5 w-32 bg-slate-100 rounded" /></td>
                    <td className="py-3.5 px-3"><div className="h-5 w-16 bg-slate-100 rounded" /></td>
                    <td className="py-3.5 px-3"><div className="h-5 w-12 bg-slate-100 rounded" /></td>
                    <td className="py-3.5 px-3"><div className="h-5 w-12 bg-slate-100 rounded" /></td>
                    <td className="py-3.5 px-3"><div className="h-5 w-14 bg-slate-100 rounded" /></td>
                    <td className="py-3.5 px-3"><div className="h-5 w-16 bg-slate-100 rounded" /></td>
                    <td className="py-3.5 px-3 text-right"><div className="h-6 w-12 bg-slate-100 rounded ml-auto" /></td>
                  </tr>
                ))
              ) : paginatedCities.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-400">
                    <div className="space-y-1.5">
                      <div className="text-sm">未找到符合当前筛选条件的官方监测城市</div>
                      {geoScope !== 'all' && searchQuery.trim() && (
                        <div>
                          <button
                            type="button"
                            onClick={() => {
                              setGeoScope('all');
                              setSelectedCountry('ALL');
                            }}
                            className="text-xs text-sky-600 hover:text-sky-700 underline cursor-pointer"
                          >
                            当前处于「{geoScope === 'domestic' ? '中国国内' : '国际海外'}」范围，点击切换为「全部全球」搜索
                          </button>
                        </div>
                      )}
                    </div>
                  </td>
                </tr>
              ) : (
                paginatedCities.map((item) => {
                  const rank = item.rank;
                  const isSelectedInSandbox = selectedCityIds.includes(item.id);

                  return (
                    <tr
                      key={item.id}
                      onClick={() => router.push(`/history?city=${item.id}&year=${item.year}`)}
                      className={`hover:bg-sky-50/60 cursor-pointer transition-colors group ${
                        isSelectedInSandbox ? 'bg-sky-50/20' : ''
                      }`}
                      title="点击跳转查看该城市历史数据"
                    >
                      {/* 排名 */}
                      <td className="py-3.5 px-3 text-center whitespace-nowrap">
                        <div className="flex justify-center">{renderRankBadge(rank)}</div>
                      </td>

                      {/* 城市与国家 */}
                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <div className="flex items-center space-x-2.5">
                          {/* 中文国家徽标 */}
                          <span
                            className="px-2 py-0.5 flex items-center justify-center shrink-0 rounded bg-slate-100 text-slate-700 text-xs font-semibold border border-slate-200/90 select-none whitespace-nowrap"
                            title={`${item.countryZh} (${item.country})`}
                          >
                            {item.countryZh}
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center space-x-1.5">
                              <span className="font-bold text-sm sm:text-base text-slate-900 group-hover:text-sky-600 transition-colors whitespace-nowrap">
                                {item.nameZh}
                              </span>
                              <span className="text-xs text-slate-500 whitespace-nowrap">({item.nameEn})</span>
                              {item.population ? (
                                <span
                                  className="text-[11px] text-slate-400 font-normal whitespace-nowrap"
                                  title={`${item.populationScope === 'metro' ? '都会区人口' : '常住人口'}: ${item.population.toLocaleString()} 人`}
                                >
                                  · 👥 {formatPopulation(item.population)}
                                </span>
                              ) : null}
                            </div>
                            {!item.isDomestic && item.country !== 'CN' && item.province && (
                              <div className="text-xs text-slate-500 truncate whitespace-nowrap font-medium">
                                {item.province}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>

                      {/* 综合 AQI */}
                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <div className="flex items-center space-x-2">
                          <span className="text-base sm:text-lg font-black text-slate-900">{item.aqiAvg}</span>
                          {renderAqiLevelTag(item.aqiAvg)}
                        </div>
                      </td>

                      {/* PM2.5 */}
                      <td className="py-3.5 px-3 text-sm sm:text-[15px] font-bold text-slate-800 whitespace-nowrap">
                        {item.pm25Avg}
                      </td>

                      {/* PM10 */}
                      <td className="py-3.5 px-3 text-sm sm:text-[15px] text-slate-700 font-semibold whitespace-nowrap">
                        {item.pm10Avg > 0 ? item.pm10Avg : '-'}
                      </td>

                      {/* 优良达标率 */}
                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <div className="flex items-center space-x-2">
                          <div className="w-16 h-2 bg-slate-100 rounded-full overflow-hidden">
                            <div
                              className="h-full bg-emerald-500 rounded-full"
                              style={{ width: `${Math.min(100, item.goodDaysRatio)}%` }}
                            />
                          </div>
                          <span className="font-extrabold text-sm sm:text-base text-emerald-700">
                            {item.goodDaysRatio}%
                          </span>
                        </div>
                      </td>

                      {/* 历史改善幅度 */}
                      <td className="py-3.5 px-3 whitespace-nowrap">
                        {item.improvementRate !== null ? (
                          <div className="flex items-center space-x-1 whitespace-nowrap">
                            {item.improvementRate < 0 ? (
                              <>
                                <TrendingDown className="w-4 h-4 text-emerald-600 shrink-0" />
                                <span className="font-extrabold text-sm sm:text-base text-emerald-600">
                                  {item.improvementRate}%
                                </span>
                              </>
                            ) : (
                              <>
                                <TrendingUp className="w-4 h-4 text-rose-500 shrink-0" />
                                <span className="font-extrabold text-sm sm:text-base text-rose-500">
                                  +{item.improvementRate}%
                                </span>
                              </>
                            )}
                            <span className="text-xs text-slate-400 whitespace-nowrap">
                              (自{item.earliestYear})
                            </span>
                          </div>
                        ) : (
                          <span className="text-slate-400 text-sm">-</span>
                        )}
                      </td>

                      {/* 加入沙盘按钮 */}
                      <td className="py-3 px-3 text-right whitespace-nowrap">
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleCity(item.id);
                          }}
                          className={`inline-flex items-center space-x-1 px-2.5 py-1 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 transition-all ${
                            isSelectedInSandbox
                              ? 'bg-sky-600 text-white shadow-sm'
                              : 'bg-slate-100 hover:bg-sky-100 text-slate-700 hover:text-sky-700 border border-slate-200'
                          }`}
                        >
                          {isSelectedInSandbox ? (
                            <>
                              <Check className="w-3 h-3 shrink-0" />
                              <span className="whitespace-nowrap">已选对比</span>
                            </>
                          ) : (
                            <>
                              <Plus className="w-3 h-3 shrink-0" />
                              <span className="whitespace-nowrap">对比</span>
                            </>
                          )}
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        </>
      ) : (
        /* 国家聚合榜单 */
        <>
          <div className="lg:hidden">
            <CountryRankingMobileCards
              loading={!mounted || !summaryReady}
              pageSize={pageSize}
              items={paginatedCountries}
              onlyPm25={onlyPm25}
              sortMetric={sortMetric}
              selectedYear={selectedYear}
              onAddCity={onAddCity}
              renderRankBadge={renderRankBadge}
              renderAqiLevelTag={renderAqiLevelTag}
            />
          </div>
          <div className="hidden lg:block overflow-x-auto rounded-xl border border-slate-200/80 shadow-sm bg-white custom-scrollbar">
          <table className="w-full min-w-[780px] text-left text-sm text-slate-700">
            <thead className="bg-slate-50/90 text-xs sm:text-[13px] font-bold text-slate-600 uppercase tracking-wider border-b border-slate-200">
              <tr>
                <th className="py-3.5 px-3 w-14 text-center whitespace-nowrap">排名</th>
                <th className="py-3.5 px-3 min-w-[150px] whitespace-nowrap">国家 / 地区</th>
                <th className="py-3.5 px-3 min-w-[120px] whitespace-nowrap">纳入监测城市数</th>
                {renderSortableTh('aqi', onlyPm25 ? '全国 PM2.5 AQI' : '全国平均 AQI', 'min-w-[110px]')}
                {renderSortableTh('pm25', 'PM2.5 全国均值 (μg/m³)', 'min-w-[130px]')}
                {renderSortableTh('goodRatio', '平均优良达标率', 'min-w-[110px]')}
                <th className="py-3.5 px-3 min-w-[170px] whitespace-nowrap">空气最好城市</th>
                <th className="py-3.5 px-3 min-w-[170px] whitespace-nowrap">空气最差城市</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {!mounted || !summaryReady ? (
                [...Array(pageSize)].map((_, i) => (
                  <tr key={i} className="animate-pulse">
                    <td className="py-3.5 px-3 text-center"><div className="h-6 w-6 bg-slate-100 rounded mx-auto" /></td>
                    <td className="py-3.5 px-3"><div className="h-5 w-32 bg-slate-100 rounded" /></td>
                    <td className="py-3.5 px-3"><div className="h-5 w-16 bg-slate-100 rounded" /></td>
                    <td className="py-3.5 px-3"><div className="h-5 w-12 bg-slate-100 rounded" /></td>
                    <td className="py-3.5 px-3"><div className="h-5 w-12 bg-slate-100 rounded" /></td>
                    <td className="py-3.5 px-3"><div className="h-5 w-14 bg-slate-100 rounded" /></td>
                    <td className="py-3.5 px-3"><div className="h-5 w-16 bg-slate-100 rounded" /></td>
                    <td className="py-3.5 px-3 text-right"><div className="h-6 w-12 bg-slate-100 rounded ml-auto" /></td>
                  </tr>
                ))
              ) : paginatedCountries.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-400">
                    <span className="text-sm">未找到符合条件的国家或地区</span>
                  </td>
                </tr>
              ) : (
                paginatedCountries.map((cItem) => {
                  const rank = cItem.rank;

                  return (
                    <tr key={cItem.countryCode} className="hover:bg-sky-50/40 transition-colors">
                      {/* 排名 */}
                      <td className="py-3.5 px-3 text-center whitespace-nowrap">
                        <div className="flex justify-center">{renderRankBadge(rank)}</div>
                      </td>

                      {/* 国家 */}
                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <div className="flex items-center space-x-2.5">
                          <span
                            className="text-lg flex items-center justify-center shrink-0 select-none"
                            title={`${cItem.nameZh} (${cItem.countryCode})`}
                          >
                            {cItem.flag}
                          </span>
                          <div>
                            <span className="font-bold text-slate-900 text-sm sm:text-base whitespace-nowrap">
                              {cItem.nameZh}
                            </span>
                            <div className="text-xs text-slate-400 whitespace-nowrap">{cItem.nameEn}</div>
                          </div>
                        </div>
                      </td>

                      {/* 城市数量 */}
                      <td className="py-3.5 px-3 font-semibold text-slate-800 text-sm sm:text-[15px] whitespace-nowrap">
                        {cItem.cityCount} 座城市
                      </td>

                      {/* 全国平均 AQI */}
                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <div className="flex items-center space-x-2">
                          <span className="text-base sm:text-lg font-black text-slate-900">{cItem.aqiAvg}</span>
                          {renderAqiLevelTag(cItem.aqiAvg)}
                        </div>
                      </td>

                      {/* 全国 PM2.5 均值 */}
                      <td className="py-3.5 px-3 font-bold text-slate-800 text-sm sm:text-[15px] whitespace-nowrap">
                        {cItem.pm25Avg}
                      </td>

                      {/* 平均达标率 */}
                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <span className="font-extrabold text-sm sm:text-base text-emerald-700">
                          {cItem.goodDaysRatioAvg}%
                        </span>
                      </td>

                      {/* 最清洁城市 */}
                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <div className="flex items-center space-x-2 whitespace-nowrap">
                          <Link
                            href={`/history?city=${cItem.cleanestCity.id}&year=${selectedYear}`}
                            className="flex items-center space-x-1.5 hover:text-sky-600 font-bold group/c1 text-slate-800 text-sm whitespace-nowrap"
                            title="点击跳转查看该城市历史数据"
                          >
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                            <span className="group-hover/c1:underline whitespace-nowrap">{cItem.cleanestCity.nameZh}</span>
                            <span className="text-xs text-slate-400 whitespace-nowrap font-normal">
                              (AQI {cItem.cleanestCity.aqiAvg})
                            </span>
                          </Link>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              onAddCity(cItem.cleanestCity.id);
                            }}
                            className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 hover:bg-sky-100 text-slate-600 transition-colors shrink-0 whitespace-nowrap cursor-pointer"
                            title="加入对比"
                          >
                            +对比
                          </button>
                        </div>
                      </td>

                      {/* 污染最重城市 */}
                      <td className="py-3 px-3 whitespace-nowrap">
                        <div className="flex items-center space-x-2 whitespace-nowrap">
                          <Link
                            href={`/history?city=${cItem.worstCity.id}&year=${selectedYear}`}
                            className="flex items-center space-x-1.5 hover:text-rose-600 font-semibold group/c2 text-slate-800 whitespace-nowrap"
                            title="点击跳转查看该城市历史数据"
                          >
                            <span className="w-1.5 h-1.5 rounded-full bg-rose-500 shrink-0" />
                            <span className="group-hover/c2:underline whitespace-nowrap">{cItem.worstCity.nameZh}</span>
                            <span className="text-[10px] text-slate-400 whitespace-nowrap">
                              (AQI {cItem.worstCity.aqiAvg})
                            </span>
                          </Link>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              onAddCity(cItem.worstCity.id);
                            }}
                            className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 hover:bg-sky-100 text-slate-600 transition-colors shrink-0 whitespace-nowrap cursor-pointer"
                            title="加入对比"
                          >
                            +对比
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        </>
      )}

      {/* 分页控制栏：居中翻页 */}
      <div className="flex items-center justify-center pt-2 border-t border-slate-100">
        <PaginationJumper
          currentPage={currentPage}
          totalPages={totalPages}
          onPageChange={setCurrentPage}
          compact={false}
        />
      </div>
    </div>
  );
}
