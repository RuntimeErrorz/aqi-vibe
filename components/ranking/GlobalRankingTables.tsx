'use client';

import React from 'react';
import Link from 'next/link';
import { Check, Plus, TrendingDown, TrendingUp } from 'lucide-react';
import { AqiBadge, RankNumber } from '@/components/ui';
import { getCNEvaluation, getUSEvaluation } from '@/lib/aqi-calculator';
import { formatPopulation } from '@/lib/constants/cities';
import type { CityRankingItem, CountryRankingItem } from '@/lib/services/history-data';
import type { StandardType } from '@/lib/types';

export type SortMetricKey = 'aqi' | 'pm25' | 'pm10' | 'goodRatio' | 'heavyDays' | 'improved';

interface CityRankingDesktopTableProps {
  loading: boolean;
  pageSize: number;
  items: Array<CityRankingItem & { rank: number }>;
  standard: StandardType;
  onlyPm25: boolean;
  selectedCityIds: string[];
  geoScope: 'all' | 'domestic' | 'international';
  searchQuery: string;
  renderSortableTh: (metric: SortMetricKey, label: string, minWidthClass: string) => React.ReactNode;
  onResetGeoScope: () => void;
  onSelectCityHistory: (cityId: string, year: number) => void;
  onToggleCity: (cityId: string) => void;
}

export const CityRankingDesktopTable: React.FC<CityRankingDesktopTableProps> = ({
  loading,
  pageSize,
  items,
  standard,
  onlyPm25,
  selectedCityIds,
  geoScope,
  searchQuery,
  renderSortableTh,
  onResetGeoScope,
  onSelectCityHistory,
  onToggleCity,
}) => {
  return (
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
          {loading ? (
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
          ) : items.length === 0 ? (
            <tr>
              <td colSpan={8} className="py-12 text-center text-slate-400">
                <div className="space-y-1.5">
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
              </td>
            </tr>
          ) : (
            items.map((item) => {
              const isSelectedInSandbox = selectedCityIds.includes(item.id);
              const evalResult =
                standard === 'CN' ? getCNEvaluation(item.aqiAvg) : getUSEvaluation(item.aqiAvg);

              return (
                <tr
                  key={item.id}
                  onClick={() => onSelectCityHistory(item.id, item.year)}
                  className={`hover:bg-sky-50/60 cursor-pointer transition-colors group ${
                    isSelectedInSandbox ? 'bg-sky-50/20' : ''
                  }`}
                  title="点击跳转查看该城市历史数据"
                >
                  <td className="py-3.5 px-3 text-center whitespace-nowrap">
                    <RankNumber rank={item.rank} className="inline-block" />
                  </td>
                  <td className="py-3.5 px-3 whitespace-nowrap">
                    <div className="flex items-center space-x-2.5">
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
                  <td className="py-3.5 px-3 whitespace-nowrap">
                    <AqiBadge
                      aqi={item.aqiAvg}
                      level={evalResult.level}
                      color={evalResult.color}
                      size="md"
                    />
                  </td>
                  <td className="py-3.5 px-3 text-sm sm:text-[15px] font-bold tabular-nums text-slate-800 whitespace-nowrap">
                    {item.pm25Avg > 0 ? item.pm25Avg : '-'}
                  </td>
                  <td className="py-3.5 px-3 text-sm sm:text-[15px] text-slate-700 font-semibold tabular-nums whitespace-nowrap">
                    {item.pm10Avg > 0 ? item.pm10Avg : '-'}
                  </td>
                  <td className="py-3.5 px-3 whitespace-nowrap">
                    <div className="flex items-center space-x-2">
                      <div className="w-16 h-2 bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-emerald-500 rounded-full"
                          style={{ width: `${Math.min(100, item.goodDaysRatio)}%` }}
                        />
                      </div>
                      <span className="font-extrabold text-sm sm:text-base tabular-nums text-emerald-700">
                        {item.goodDaysRatio}%
                      </span>
                    </div>
                  </td>
                  <td className="py-3.5 px-3 whitespace-nowrap">
                    {item.improvementRate !== null ? (
                      <div className="flex items-center space-x-1 whitespace-nowrap">
                        {item.improvementRate < 0 ? (
                          <>
                            <TrendingDown className="w-4 h-4 text-emerald-600 shrink-0" />
                            <span className="font-extrabold text-sm sm:text-base tabular-nums text-emerald-600">
                              {item.improvementRate}%
                            </span>
                          </>
                        ) : (
                          <>
                            <TrendingUp className="w-4 h-4 text-rose-500 shrink-0" />
                            <span className="font-extrabold text-sm sm:text-base tabular-nums text-rose-500">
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
                  <td className="py-3 px-3 text-right whitespace-nowrap">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleCity(item.id);
                      }}
                      className={`inline-flex items-center space-x-1 px-2.5 py-1 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 transition-all cursor-pointer ${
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
  );
};

interface CountryRankingDesktopTableProps {
  loading: boolean;
  pageSize: number;
  items: Array<CountryRankingItem & { rank: number }>;
  standard: StandardType;
  onlyPm25: boolean;
  selectedYear: number;
  renderSortableTh: (metric: SortMetricKey, label: string, minWidthClass: string) => React.ReactNode;
  onAddCity: (cityId: string) => void;
}

export const CountryRankingDesktopTable: React.FC<CountryRankingDesktopTableProps> = ({
  loading,
  pageSize,
  items,
  standard,
  onlyPm25,
  selectedYear,
  renderSortableTh,
  onAddCity,
}) => {
  return (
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
          {loading ? (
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
          ) : items.length === 0 ? (
            <tr>
              <td colSpan={8} className="py-12 text-center text-slate-400">
                <span className="text-sm">未找到符合条件的国家或地区</span>
              </td>
            </tr>
          ) : (
            items.map((cItem) => {
              const evalResult =
                standard === 'CN' ? getCNEvaluation(cItem.aqiAvg) : getUSEvaluation(cItem.aqiAvg);

              return (
                <tr key={cItem.countryCode} className="hover:bg-sky-50/40 transition-colors">
                  <td className="py-3.5 px-3 text-center whitespace-nowrap">
                    <RankNumber rank={cItem.rank} className="inline-block" />
                  </td>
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
                  <td className="py-3.5 px-3 font-semibold tabular-nums text-slate-800 text-sm sm:text-[15px] whitespace-nowrap">
                    {cItem.cityCount} 座城市
                  </td>
                  <td className="py-3.5 px-3 whitespace-nowrap">
                    <AqiBadge
                      aqi={cItem.aqiAvg}
                      level={evalResult.level}
                      color={evalResult.color}
                      size="md"
                    />
                  </td>
                  <td className="py-3.5 px-3 font-bold tabular-nums text-slate-800 text-sm sm:text-[15px] whitespace-nowrap">
                    {cItem.pm25Avg > 0 ? cItem.pm25Avg : '-'}
                  </td>
                  <td className="py-3.5 px-3 whitespace-nowrap">
                    <span className="font-extrabold text-sm sm:text-base tabular-nums text-emerald-700">
                      {cItem.goodDaysRatioAvg}%
                    </span>
                  </td>
                  <td className="py-3.5 px-3 whitespace-nowrap">
                    <div className="flex items-center space-x-2 whitespace-nowrap">
                      <Link
                        href={`/history?city=${cItem.cleanestCity.id}&year=${selectedYear}`}
                        className="flex items-center space-x-1.5 hover:text-sky-600 font-bold group/c1 text-slate-800 text-sm whitespace-nowrap"
                        title="点击跳转查看该城市历史数据"
                      >
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                        <span className="group-hover/c1:underline whitespace-nowrap">
                          {cItem.cleanestCity.nameZh}
                        </span>
                        <span className="text-xs text-slate-400 whitespace-nowrap font-normal tabular-nums">
                          (AQI {cItem.cleanestCity.aqiAvg})
                        </span>
                      </Link>
                      <button
                        type="button"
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
                  <td className="py-3 px-3 whitespace-nowrap">
                    <div className="flex items-center space-x-2 whitespace-nowrap">
                      <Link
                        href={`/history?city=${cItem.worstCity.id}&year=${selectedYear}`}
                        className="flex items-center space-x-1.5 hover:text-rose-600 font-semibold group/c2 text-slate-800 whitespace-nowrap"
                        title="点击跳转查看该城市历史数据"
                      >
                        <span className="w-1.5 h-1.5 rounded-full bg-rose-500 shrink-0" />
                        <span className="group-hover/c2:underline whitespace-nowrap">
                          {cItem.worstCity.nameZh}
                        </span>
                        <span className="text-[10px] text-slate-400 whitespace-nowrap tabular-nums">
                          (AQI {cItem.worstCity.aqiAvg})
                        </span>
                      </Link>
                      <button
                        type="button"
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
  );
};
