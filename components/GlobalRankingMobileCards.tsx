'use client';

import React from 'react';
import Link from 'next/link';
import { Plus, Check } from 'lucide-react';
import type { CityRankingItem, CountryRankingItem } from '@/lib/services/history-data';
import { formatPopulation } from '@/lib/constants/cities';

export type RankedCityRow = CityRankingItem & { rank: number };
export type RankedCountryRow = CountryRankingItem & { rank: number };
export type RankingSortMetric = 'aqi' | 'pm25' | 'pm10' | 'goodRatio' | 'heavyDays' | 'improved';

interface CityRankingCardsProps {
  loading: boolean;
  pageSize: number;
  items: RankedCityRow[];
  onlyPm25: boolean;
  sortMetric: RankingSortMetric;
  selectedCityIds: string[];
  geoScope: 'all' | 'domestic' | 'international';
  searchQuery: string;
  onResetGeoScope: () => void;
  onSelectCityHistory: (cityId: string, year: number) => void;
  onToggleCity: (cityId: string) => void;
  renderRankBadge: (rank: number) => React.ReactNode;
  renderAqiLevelTag: (aqi: number) => React.ReactNode;
}

export const CityRankingMobileCards: React.FC<CityRankingCardsProps> = ({
  loading,
  pageSize,
  items,
  onlyPm25,
  sortMetric,
  selectedCityIds,
  geoScope,
  searchQuery,
  onResetGeoScope,
  onSelectCityHistory,
  onToggleCity,
  renderAqiLevelTag,
}) => {
  if (loading) {
    return (
      <div className="rounded-xl border border-slate-200/80 bg-white divide-y divide-slate-100 overflow-hidden shadow-2xs">
        {Array.from({ length: Math.min(pageSize, 8) }).map((_, i) => (
          <div key={i} className="px-2.5 sm:px-3 py-2.5 space-y-1.5 animate-pulse">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 sm:gap-2">
                <div className="h-4 w-5 bg-slate-100 rounded" />
                <div className="h-4 w-32 bg-slate-100 rounded" />
              </div>
              <div className="h-5 w-20 bg-slate-100 rounded" />
            </div>
            <div className="pl-6 sm:pl-7 h-3.5 w-4/5 bg-slate-50 rounded" />
          </div>
        ))}
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="rounded-xl border border-slate-200/80 bg-white py-10 px-4 text-center text-slate-400 space-y-1.5">
        <div className="text-sm">未找到符合当前筛选条件的官方监测城市</div>
        {geoScope !== 'all' && searchQuery.trim() && (
          <div>
            <button
              type="button"
              onClick={onResetGeoScope}
              className="text-xs text-sky-600 hover:text-sky-700 underline cursor-pointer"
            >
              当前处于「{geoScope === 'domestic' ? '中国国内' : '国际海外'}」范围，点击切换为「全部全球」搜索
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-slate-200/80 bg-white divide-y divide-slate-100 overflow-hidden shadow-2xs">
      {items.map((item) => {
        const isSelected = selectedCityIds.includes(item.id);
        return (
          <div
            key={item.id}
            onClick={() => onSelectCityHistory(item.id, item.year)}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelectCityHistory(item.id, item.year);
              }
            }}
            className={`px-2.5 sm:px-3 py-2.5 transition-colors cursor-pointer ${
              isSelected ? 'bg-sky-50/40' : 'hover:bg-slate-50/70 active:bg-sky-50/50'
            }`}
          >
            {/* 第一行：纯排版排名 + 城市/国家 + AQI等级 + 轻量对比按钮 */}
            <div className="flex items-start justify-between gap-1.5 sm:gap-2">
              <div className="flex items-baseline gap-1.5 sm:gap-2 min-w-0 flex-1">
                <span className="min-w-[18px] sm:min-w-[20px] text-right text-xs font-bold text-slate-400 tabular-nums shrink-0">
                  {item.rank}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-1.5 min-w-0">
                    <span className="font-bold text-[13.5px] text-slate-900 truncate leading-tight">
                      {item.nameZh}
                    </span>
                    <span className="text-[11px] font-medium text-slate-400 shrink-0 leading-tight">
                      {item.countryZh}
                    </span>
                  </div>
                  <div className="text-[10.5px] text-slate-400 truncate leading-tight mt-0.5">
                    <span>{item.nameEn}</span>
                    {item.population ? (
                      <span
                        title={`${item.populationScope === 'metro' ? '都会区人口' : '常住人口'}: ${item.population.toLocaleString()} 人`}
                      >
                        {' · '}
                        {formatPopulation(item.population)}
                      </span>
                    ) : null}
                    {!item.isDomestic && item.country !== 'CN' && item.province ? (
                      <span>{` · ${item.province}`}</span>
                    ) : null}
                  </div>
                </div>
              </div>

              <div className="flex items-center space-x-2 shrink-0">
                <div
                  title={onlyPm25 ? 'PM2.5 AQI' : '综合 AQI'}
                  className="flex items-center space-x-1"
                >
                  <span
                    className={`text-[15px] font-black leading-none tabular-nums ${
                      sortMetric === 'aqi' ? 'text-sky-700' : 'text-slate-900'
                    }`}
                  >
                    {item.aqiAvg}
                  </span>
                  {renderAqiLevelTag(item.aqiAvg)}
                </div>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleCity(item.id);
                  }}
                  aria-label={isSelected ? `移出对比 ${item.nameZh}` : `加入对比 ${item.nameZh}`}
                  className={`inline-flex items-center space-x-0.5 px-2 py-0.5 rounded-md text-[11px] font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-sky-600 text-white'
                      : 'text-slate-500 bg-slate-100/90 hover:bg-sky-50 hover:text-sky-700'
                  }`}
                >
                  {isSelected ? (
                    <>
                      <Check className="w-3 h-3 shrink-0" />
                      <span>已选</span>
                    </>
                  ) : (
                    <>
                      <Plus className="w-3 h-3 shrink-0" />
                      <span>对比</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* 第二行：与城市名左对齐的四列指标（紧凑字号与间距 + 安全换行，避免窄屏右侧截断） */}
            <div className="pl-6 sm:pl-7 mt-1.5 flex flex-wrap items-center justify-between gap-x-1.5 gap-y-0.5 text-[11px] sm:text-xs leading-snug">
              <div className="whitespace-nowrap" title="PM2.5 年均浓度 (μg/m³)">
                <span className="text-slate-400 mr-0.5">PM2.5</span>
                <span
                  className={`tabular-nums ${
                    sortMetric === 'pm25' ? 'font-extrabold text-sky-700' : 'font-bold text-slate-700'
                  }`}
                >
                  {item.pm25Avg}
                </span>
              </div>

              <div className="whitespace-nowrap" title="PM10 年均浓度 (μg/m³)">
                <span className="text-slate-400 mr-0.5">PM10</span>
                <span
                  className={`tabular-nums ${
                    sortMetric === 'pm10' ? 'font-extrabold text-sky-700' : 'font-bold text-slate-700'
                  }`}
                >
                  {item.pm10Avg > 0 ? item.pm10Avg : '-'}
                </span>
              </div>

              <div
                className="whitespace-nowrap"
                title={`优良达标率 ${item.goodDaysRatio}% · 重污染 ${item.heavyPollutionDays} 天`}
              >
                {sortMetric === 'heavyDays' ? (
                  <>
                    <span className="text-slate-400 mr-0.5">重污</span>
                    <span className="font-extrabold text-rose-600 tabular-nums">
                      {item.heavyPollutionDays}天
                    </span>
                  </>
                ) : (
                  <>
                    <span className="text-slate-400 mr-0.5">优良</span>
                    <span
                      className={`tabular-nums ${
                        sortMetric === 'goodRatio'
                          ? 'font-extrabold text-sky-700'
                          : 'font-bold text-emerald-700'
                      }`}
                    >
                      {item.goodDaysRatio}%
                    </span>
                  </>
                )}
              </div>

              <div
                className="whitespace-nowrap text-right"
                title={
                  item.improvementRate !== null
                    ? `较 ${item.earliestYear} 年基准变化 ${
                        item.improvementRate > 0 ? `+${item.improvementRate}` : item.improvementRate
                      }%`
                    : '暂无基准对比数据'
                }
              >
                {item.improvementRate !== null ? (
                  <>
                    <span className="text-slate-400 mr-0.5">较{String(item.earliestYear).slice(-2)}年</span>
                    <span
                      className={`tabular-nums ${
                        sortMetric === 'improved'
                          ? 'font-extrabold text-sky-700'
                          : item.improvementRate < 0
                          ? 'font-bold text-emerald-600'
                          : 'font-bold text-rose-500'
                      }`}
                    >
                      {item.improvementRate > 0 ? `+${item.improvementRate}%` : `${item.improvementRate}%`}
                    </span>
                  </>
                ) : (
                  <span className="text-slate-300">-</span>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
};

interface CountryRankingCardsProps {
  loading: boolean;
  pageSize: number;
  items: RankedCountryRow[];
  onlyPm25: boolean;
  sortMetric: RankingSortMetric;
  selectedYear: number;
  onAddCity: (cityId: string) => void;
  renderRankBadge: (rank: number) => React.ReactNode;
  renderAqiLevelTag: (aqi: number) => React.ReactNode;
}

export const CountryRankingMobileCards: React.FC<CountryRankingCardsProps> = ({
  loading,
  pageSize,
  items,
  onlyPm25,
  sortMetric,
  selectedYear,
  onAddCity,
  renderAqiLevelTag,
}) => {
  if (loading) {
    return (
      <div className="rounded-xl border border-slate-200/80 bg-white divide-y divide-slate-100 overflow-hidden shadow-2xs">
        {Array.from({ length: Math.min(pageSize, 8) }).map((_, i) => (
          <div key={i} className="px-2.5 sm:px-3 py-2.5 space-y-1.5 animate-pulse">
            <div className="flex justify-between">
              <div className="h-4 w-32 bg-slate-100 rounded" />
              <div className="h-5 w-16 bg-slate-100 rounded" />
            </div>
            <div className="pl-6 sm:pl-7 h-3.5 w-3/4 bg-slate-50 rounded" />
          </div>
        ))}
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="rounded-xl border border-slate-200/80 bg-white py-10 px-4 text-center text-slate-400 text-sm">
        未找到符合条件的国家或地区
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-slate-200/80 bg-white divide-y divide-slate-100 overflow-hidden shadow-2xs">
      {items.map((cItem) => (
        <div key={cItem.countryCode} className="px-2.5 sm:px-3 py-2.5 space-y-1.5">
          {/* 第一行：排名 + 国旗国家 + 城市数 + 全国平均 AQI */}
          <div className="flex items-center justify-between gap-1.5 sm:gap-2">
            <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1">
              <span className="min-w-[18px] sm:min-w-[20px] text-right text-xs font-bold text-slate-400 tabular-nums shrink-0">
                {cItem.rank}
              </span>
              <span className="text-base leading-none shrink-0 select-none">{cItem.flag}</span>
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-1.5 min-w-0">
                  <span className="font-bold text-[13.5px] text-slate-900 truncate leading-tight">
                    {cItem.nameZh}
                  </span>
                  <span className="text-[11px] text-slate-400 shrink-0 leading-tight">
                    {cItem.cityCount}城
                  </span>
                </div>
                <div className="text-[10.5px] text-slate-400 truncate leading-tight mt-0.5">
                  <span>{cItem.nameEn}</span>
                  <span>{' · PM2.5 '}</span>
                  <span
                    className={
                      sortMetric === 'pm25' ? 'font-bold text-sky-700' : 'font-semibold text-slate-600'
                    }
                  >
                    {cItem.pm25Avg}
                  </span>
                  <span>{' · 优良 '}</span>
                  <span
                    className={
                      sortMetric === 'goodRatio' ? 'font-bold text-sky-700' : 'font-semibold text-emerald-700'
                    }
                  >
                    {cItem.goodDaysRatioAvg}%
                  </span>
                </div>
              </div>
            </div>

            <div
              title={onlyPm25 ? '全国 PM2.5 AQI' : '全国平均 AQI'}
              className="flex items-center space-x-1 shrink-0"
            >
              <span
                className={`text-[15px] font-black leading-none tabular-nums ${
                  sortMetric === 'aqi' ? 'text-sky-700' : 'text-slate-900'
                }`}
              >
                {cItem.aqiAvg}
              </span>
              {renderAqiLevelTag(cItem.aqiAvg)}
            </div>
          </div>

          {/* 第二行：最好 & 最差代表城市（与国家名左对齐平铺行） */}
          <div className="pl-6 sm:pl-7 grid grid-cols-1 xs:grid-cols-2 gap-1.5 text-xs">
            <div className="flex items-center justify-between gap-1.5 min-w-0">
              <Link
                href={`/history?city=${cItem.cleanestCity.id}&year=${selectedYear}`}
                className="flex items-center space-x-1 min-w-0 hover:text-sky-600 text-slate-700 font-semibold"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                <span className="text-slate-400 font-normal shrink-0">最好</span>
                <span className="truncate">{cItem.cleanestCity.nameZh}</span>
                <span className="text-slate-400 font-normal shrink-0 tabular-nums">
                  ({cItem.cleanestCity.aqiAvg})
                </span>
              </Link>
              <button
                type="button"
                onClick={() => onAddCity(cItem.cleanestCity.id)}
                className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 hover:bg-sky-50 text-slate-500 hover:text-sky-700 font-semibold shrink-0 cursor-pointer leading-none"
              >
                +对比
              </button>
            </div>

            <div className="flex items-center justify-between gap-1.5 min-w-0">
              <Link
                href={`/history?city=${cItem.worstCity.id}&year=${selectedYear}`}
                className="flex items-center space-x-1 min-w-0 hover:text-rose-600 text-slate-700 font-semibold"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-rose-500 shrink-0" />
                <span className="text-slate-400 font-normal shrink-0">最差</span>
                <span className="truncate">{cItem.worstCity.nameZh}</span>
                <span className="text-slate-400 font-normal shrink-0 tabular-nums">
                  ({cItem.worstCity.aqiAvg})
                </span>
              </Link>
              <button
                type="button"
                onClick={() => onAddCity(cItem.worstCity.id)}
                className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 hover:bg-sky-50 text-slate-500 hover:text-sky-700 font-semibold shrink-0 cursor-pointer leading-none"
              >
                +对比
              </button>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
};
