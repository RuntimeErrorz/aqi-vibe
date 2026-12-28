'use client';

import React from 'react';
import { Calendar } from 'lucide-react';
import { AqiBadge, RankingListShell } from '@/components/ui';
import { evaluateAQI } from '@/lib/aqi-calculator';
import { formatLocalTimeForCityWithTz } from '@/lib/datasources/freshness';
import type { CityMeta, ForecastDay, StandardType } from '@/lib/types';

interface Forecast5DaySectionProps {
  selectedCity: CityMeta;
  forecastData: { list: ForecastDay[]; source: string };
  standard: StandardType;
  onlyPm25: boolean;
  loading: boolean;
}

const WEEK_DAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export const Forecast5DaySection: React.FC<Forecast5DaySectionProps> = ({
  selectedCity,
  forecastData,
  standard,
  onlyPm25,
  loading,
}) => {
  const cityTodayStr = formatLocalTimeForCityWithTz(
    Date.now(),
    selectedCity.country,
    selectedCity.longitude,
    selectedCity.latitude
  ).localTime.slice(0, 10);

  const forecastRows = forecastData.list.map((f) => {
    const evalRes = evaluateAQI({ pm25: f.avg }, standard, onlyPm25, 'daily');
    const [yy, mm, dd] = f.day.split('-').map(Number);
    const utcDate = Number.isFinite(yy) && Number.isFinite(mm) && Number.isFinite(dd)
      ? new Date(Date.UTC(yy, mm - 1, dd))
      : null;
    const weekName = utcDate && !isNaN(utcDate.getTime()) ? WEEK_DAYS[utcDate.getUTCDay()] : '';
    const isToday = f.day === cityTodayStr;
    return { ...f, evalRes, weekName, isToday };
  });

  const sourceLabel = forecastData.source.includes('WAQI')
    ? 'WAQI'
    : forecastData.source.includes('和风')
    ? '和风天气'
    : forecastData.source.includes('CAMS') || forecastData.source.includes('ECMWF')
    ? 'ECMWF CAMS'
    : forecastData.source;

  return (
    <section className="glass-panel rounded-2xl p-3 sm:p-5 space-y-3 sm:space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center flex-wrap gap-2">
          <Calendar className="w-4 h-4 sm:w-5 sm:h-5 text-indigo-600 shrink-0" />
          <h3 className="text-base sm:text-lg font-bold text-slate-900">未来 5 天空气质量预测</h3>
          {forecastData.source && (
            <span
              className="inline-flex items-center px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-500 border border-slate-200/80 text-[11px] font-medium leading-tight whitespace-nowrap"
              title={forecastData.source}
            >
              {sourceLabel}
            </span>
          )}
        </div>
      </div>

      {loading ? (
        <>
          <div className="md:hidden">
            <RankingListShell>
              {[1, 2, 3, 4, 5].map((i) => (
                <div key={i} className="px-3 py-2.5 space-y-1.5 animate-pulse">
                  <div className="flex items-center justify-between">
                    <div className="h-4 w-24 bg-slate-100 rounded" />
                    <div className="h-5 w-20 bg-slate-100 rounded" />
                  </div>
                  <div className="flex items-center justify-between">
                    <div className="h-3 w-24 bg-slate-50 rounded" />
                    <div className="h-3 w-28 bg-slate-50 rounded" />
                  </div>
                </div>
              ))}
            </RankingListShell>
          </div>
          <div className="hidden md:grid md:grid-cols-3 lg:grid-cols-5 gap-3">
            {[1, 2, 3, 4, 5].map((i) => (
              <div
                key={i}
                className="p-3.5 rounded-xl bg-slate-50/80 border border-slate-200/70 space-y-3 animate-pulse"
              >
                <div className="flex items-center justify-between">
                  <div className="h-3.5 w-16 bg-slate-200 rounded" />
                  <div className="h-5 w-16 bg-slate-200 rounded-md" />
                </div>
                <div className="pt-2.5 border-t border-slate-200/60 space-y-2">
                  <div className="h-3 w-full bg-slate-100 rounded" />
                  <div className="h-2.5 w-4/5 bg-slate-100 rounded" />
                </div>
              </div>
            ))}
          </div>
        </>
      ) : forecastRows.length === 0 ? (
        <div className="p-8 text-center text-slate-400 text-xs">
          当前城市暂无未来 5 天空气质量预报发布
        </div>
      ) : (
        <>
          <div className="md:hidden">
            <RankingListShell>
              {forecastRows.map((row) => (
                <div key={row.day} className="px-3 py-2.5 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-sm font-bold text-slate-900 tabular-nums">
                        {row.day.slice(5)}
                      </span>
                      {row.isToday ? (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 border border-sky-200/70 font-semibold leading-none">
                          今天
                        </span>
                      ) : (
                        <span className="text-xs text-slate-500 font-medium">{row.weekName}</span>
                      )}
                    </div>
                    <AqiBadge
                      aqi={row.evalRes.aqi}
                      level={row.evalRes.level}
                      color={row.evalRes.color}
                    />
                  </div>

                  <div className="flex items-center justify-between gap-2 text-xs text-slate-400 tabular-nums leading-tight">
                    <span>
                      PM2.5 <b className="text-slate-700 font-semibold">{row.avg}</b>
                      <span className="text-[10px] ml-0.5">μg/m³</span>
                    </span>
                    <span className="text-[11px] whitespace-nowrap">
                      波动 {row.min} ~ {row.max} μg/m³
                    </span>
                  </div>
                </div>
              ))}
            </RankingListShell>
          </div>

          <div className="hidden md:grid md:grid-cols-3 lg:grid-cols-5 gap-3">
            {forecastRows.map((row) => (
              <div
                key={row.day}
                className="p-3.5 rounded-xl bg-slate-50/70 border border-slate-200/80 flex flex-col justify-between hover:border-sky-300 hover:bg-white hover:shadow-xs transition-all"
              >
                <div className="flex items-center justify-between gap-1.5 mb-2.5">
                  <div className="flex items-center gap-1.5">
                    <span className="text-sm font-bold text-slate-900 tabular-nums">
                      {row.day.slice(5)}
                    </span>
                    {row.isToday ? (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 border border-sky-200/70 font-semibold leading-none">
                        今天
                      </span>
                    ) : (
                      <span className="text-xs text-slate-500 font-medium">{row.weekName}</span>
                    )}
                  </div>
                </div>

                <div className="mb-3">
                  <AqiBadge
                    aqi={row.evalRes.aqi}
                    level={row.evalRes.level}
                    color={row.evalRes.color}
                    size="md"
                  />
                </div>

                <div className="pt-2.5 border-t border-slate-200/70 text-xs space-y-1 tabular-nums">
                  <div className="flex items-center justify-between text-slate-500">
                    <span className="text-[11px]">PM2.5 均值</span>
                    <span className="font-bold text-slate-800">{row.avg} μg/m³</span>
                  </div>
                  <div className="flex items-center justify-between text-slate-400 text-[11px]">
                    <span>日波动</span>
                    <span>
                      {row.min} ~ {row.max}
                    </span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
};
