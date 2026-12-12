'use client';

import React, { useMemo, useState, useEffect } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { CalendarHeatmapDay } from '@/lib/types';

interface MobileCalendarHeatmapProps {
  dataMap: Map<string, CalendarHeatmapDay>;
  year: number;
  onlyPm25: boolean;
  filterRange: [number, number];
  isFiltered: boolean;
  latestDateStr?: string;
}

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const QUARTERS: number[][] = [
  [1, 2, 3],
  [4, 5, 6],
  [7, 8, 9],
  [10, 11, 12],
];

function getAqiColor(aqi: number): string {
  if (aqi <= 50) return '#10b981';
  if (aqi <= 100) return '#eab308';
  if (aqi <= 150) return '#f97316';
  if (aqi <= 200) return '#ef4444';
  if (aqi <= 300) return '#8b5cf6';
  return '#7f1d1d';
}

function isDayInRange(aqi: number, filterRange: [number, number]): boolean {
  const isMinAtEdge = filterRange[0] <= 0;
  const isMaxAtEdge = filterRange[1] >= 300;
  const matchMin = isMinAtEdge ? true : aqi >= filterRange[0];
  const matchMax = isMaxAtEdge ? true : aqi <= filterRange[1];
  return matchMin && matchMax;
}

interface MonthGridMeta {
  month: number;
  leadingEmpty: number;
  days: Array<{
    dayNum: number;
    dateStr: string;
    record?: CalendarHeatmapDay;
    inRange: boolean;
  }>;
  validCount: number;
  matchedCount: number;
  avgAqi: number | null;
}

export const MobileCalendarHeatmap: React.FC<MobileCalendarHeatmapProps> = ({
  dataMap,
  year,
  onlyPm25,
  filterRange,
  isFiltered,
  latestDateStr,
}) => {
  const [expandedMonth, setExpandedMonth] = useState<number | null>(null);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);

  // 年份变更时收起展开态，避免残留旧年份日期
  useEffect(() => {
    setExpandedMonth(null);
    setSelectedDate(null);
  }, [year]);

  // 预计算 12 个月的精确公历排布与月度汇总
  const monthsData = useMemo<MonthGridMeta[]>(() => {
    return Array.from({ length: 12 }, (_, idx) => {
      const month = idx + 1;
      const monthStr = String(month).padStart(2, '0');
      const daysInMonth = new Date(year, month, 0).getDate();
      // 周一为每周首日 (0=周一 .. 6=周日)
      const firstDayJs = new Date(year, month - 1, 1).getDay();
      const leadingEmpty = (firstDayJs + 6) % 7;

      const days: MonthGridMeta['days'] = [];
      let validCount = 0;
      let matchedCount = 0;
      let aqiSum = 0;

      for (let d = 1; d <= daysInMonth; d++) {
        const dateStr = `${year}-${monthStr}-${String(d).padStart(2, '0')}`;
        const rec = dataMap.get(dateStr);
        const isValid = Boolean(rec && typeof rec.aqi === 'number' && Number.isFinite(rec.aqi) && rec.aqi > 0);
        const validRec = isValid ? rec : undefined;
        const inRange = validRec ? isDayInRange(validRec.aqi, filterRange) : false;

        if (validRec) {
          validCount++;
          aqiSum += validRec.aqi;
          if (inRange) matchedCount++;
        }

        days.push({
          dayNum: d,
          dateStr,
          record: validRec,
          inRange,
        });
      }

      return {
        month,
        leadingEmpty,
        days,
        validCount,
        matchedCount,
        avgAqi: validCount > 0 ? Math.round(aqiSum / validCount) : null,
      };
    });
  }, [dataMap, year, filterRange]);

  const activeMonthMeta = useMemo(
    () => (expandedMonth !== null ? monthsData[expandedMonth - 1] ?? null : null),
    [expandedMonth, monthsData]
  );

  // 展开月份后，自动选中该月首个命中（或首个有效）日期，确保详情卡即时可见
  const resolvedSelectedDay = useMemo<CalendarHeatmapDay | null>(() => {
    if (!activeMonthMeta) return null;
    if (selectedDate) {
      const explicit = activeMonthMeta.days.find((d) => d.dateStr === selectedDate && d.record);
      if (explicit?.record) return explicit.record;
    }
    const firstMatched = activeMonthMeta.days.find((d) => d.record && d.inRange);
    if (firstMatched?.record) return firstMatched.record;
    const firstValid = activeMonthMeta.days.find((d) => d.record);
    return firstValid?.record ?? null;
  }, [activeMonthMeta, selectedDate]);

  const handleToggleMonth = (month: number) => {
    if (expandedMonth === month) {
      setExpandedMonth(null);
      setSelectedDate(null);
    } else {
      setExpandedMonth(month);
      setSelectedDate(null);
    }
  };

  const handleStepMonth = (delta: number) => {
    if (expandedMonth === null) return;
    const next = ((expandedMonth - 1 + delta + 12) % 12) + 1;
    setExpandedMonth(next);
    setSelectedDate(null);
  };

  const formatMetric = (val?: number, unit = 'μg/m³') =>
    val !== undefined && val !== null ? (
      <>
        <span className="font-bold text-slate-800 tabular-nums">{val}</span>
        <span className="text-[10px] text-slate-400 font-normal ml-0.5">{unit}</span>
      </>
    ) : (
      <span className="text-slate-300">--</span>
    );

  const selectedWeekday = useMemo(() => {
    if (!resolvedSelectedDay) return '';
    const dt = new Date(resolvedSelectedDay.date + 'T00:00:00');
    return !isNaN(dt.getTime()) ? WEEKDAY_NAMES[dt.getDay()] : '';
  }, [resolvedSelectedDay]);

  return (
    <div className="space-y-2.5 pt-1">
      {/* 按 4 个季度排布 12 个月：3 列 × 4 行，全屏直览全年 365 天，彻底告别左右滑动 */}
      {QUARTERS.map((quarterMonths, qIdx) => {
        const isQuarterExpanded = expandedMonth !== null && quarterMonths.includes(expandedMonth);

        return (
          <div key={qIdx} className="space-y-2">
            <div className="grid grid-cols-3 gap-2">
              {quarterMonths.map((m) => {
                const meta = monthsData[m - 1];
                const isActive = expandedMonth === m;
                const avgColor = meta.avgAqi !== null ? getAqiColor(meta.avgAqi) : '#94a3b8';

                return (
                  <button
                    key={m}
                    type="button"
                    onClick={() => handleToggleMonth(m)}
                    aria-expanded={isActive}
                    className={`text-left rounded-xl p-2 border transition-all cursor-pointer select-none ${
                      isActive
                        ? 'bg-sky-50/50 border-sky-400 ring-2 ring-sky-500/20 shadow-xs'
                        : 'bg-slate-50/60 border-slate-200/80 hover:border-slate-300 hover:bg-white'
                    }`}
                  >
                    {/* 月份标题与均/命中数 */}
                    <div className="flex items-center justify-between gap-1 mb-1.5">
                      <span className={`text-xs font-bold ${isActive ? 'text-sky-700' : 'text-slate-800'}`}>
                        {m}月
                      </span>
                      {isFiltered ? (
                        <span
                          className={`text-[10px] font-mono font-bold px-1 py-0.2 rounded tabular-nums ${
                            meta.matchedCount > 0
                              ? 'bg-sky-100 text-sky-700'
                              : 'bg-slate-100 text-slate-400'
                          }`}
                        >
                          {meta.matchedCount}天
                        </span>
                      ) : meta.avgAqi !== null ? (
                        <span
                          className="text-[10px] font-mono font-bold px-1 py-0.2 rounded tabular-nums"
                          style={{
                            backgroundColor: `${avgColor}18`,
                            color: avgColor,
                          }}
                        >
                          {meta.avgAqi}
                        </span>
                      ) : (
                        <span className="text-[10px] text-slate-300 font-mono">--</span>
                      )}
                    </div>

                    {/* 7 列迷你日历热力矩阵 */}
                    <div className="grid grid-cols-7 gap-[2px]">
                      {Array.from({ length: meta.leadingEmpty }).map((_, emptyIdx) => (
                        <span key={`e-${emptyIdx}`} className="aspect-square" />
                      ))}
                      {meta.days.map((d) => {
                        if (!d.record) {
                          const isPastMissing = Boolean(latestDateStr && d.dateStr <= latestDateStr);
                          return (
                            <span
                              key={d.dateStr}
                              className={`aspect-square rounded-[2px] ${
                                isPastMissing
                                  ? 'bg-slate-200/90 ring-1 ring-inset ring-slate-300/70'
                                  : 'bg-slate-100/80'
                              }`}
                            />
                          );
                        }
                        return (
                          <span
                            key={d.dateStr}
                            className="aspect-square rounded-[2px] transition-opacity"
                            style={
                              d.inRange
                                ? { backgroundColor: d.record.color }
                                : { backgroundColor: '#cbd5e1', opacity: 0.35 }
                            }
                          />
                        );
                      })}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* 当前季度某月被点击时，紧贴该季度行下方平滑展开月度大格与六项实测详情 */}
            {isQuarterExpanded && activeMonthMeta && (
              <div className="rounded-2xl bg-slate-50/95 border border-sky-200/90 p-3 space-y-3 shadow-sm">
                {/* 展开区头部：月份、统计、上下月切换与收起 */}
                <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-200/80">
                  <div className="min-w-0">
                    <div className="flex items-center space-x-2">
                      <span className="text-sm font-bold text-slate-900">
                        {year}年 {activeMonthMeta.month}月
                      </span>
                      <span className="text-[11px] font-mono text-slate-500">
                        {isFiltered
                          ? `命中 ${activeMonthMeta.matchedCount} / ${activeMonthMeta.validCount} 天`
                          : activeMonthMeta.avgAqi !== null
                          ? `实测 ${activeMonthMeta.validCount} 天 · 均 AQI ${activeMonthMeta.avgAqi}`
                          : '本月暂无记录'}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center space-x-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleStepMonth(-1)}
                      aria-label="上一月"
                      className="p-1 rounded-lg bg-white border border-slate-200 text-slate-600 hover:text-sky-600 hover:border-sky-300 cursor-pointer"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleStepMonth(1)}
                      aria-label="下一月"
                      className="p-1 rounded-lg bg-white border border-slate-200 text-slate-600 hover:text-sky-600 hover:border-sky-300 cursor-pointer"
                    >
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setExpandedMonth(null);
                        setSelectedDate(null);
                      }}
                      aria-label="收起月度详情"
                      className="p-1 rounded-lg bg-white border border-slate-200 text-slate-500 hover:text-slate-900 cursor-pointer ml-0.5"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {/* 星期标头 */}
                <div className="grid grid-cols-7 gap-1 text-center text-[10px] font-semibold text-slate-400">
                  {WEEKDAYS.map((w) => (
                    <span key={w}>{w}</span>
                  ))}
                </div>

                {/* 放大日历网格（支持拇指点选查看任意一天六项指标） */}
                <div className="grid grid-cols-7 gap-1">
                  {Array.from({ length: activeMonthMeta.leadingEmpty }).map((_, emptyIdx) => (
                    <span key={`ze-${emptyIdx}`} />
                  ))}
                  {activeMonthMeta.days.map((d) => {
                    const rec = d.record;
                    const isSelected = Boolean(resolvedSelectedDay && resolvedSelectedDay.date === d.dateStr);

                    if (!rec) {
                      return (
                        <div
                          key={d.dateStr}
                          className="min-h-[38px] rounded-lg bg-white/60 border border-slate-100 flex flex-col items-center justify-center text-slate-300 select-none"
                        >
                          <span className="text-[11px] font-medium leading-none">{d.dayNum}</span>
                          <span className="text-[9px] mt-0.5 leading-none">--</span>
                        </div>
                      );
                    }

                    return (
                      <button
                        key={d.dateStr}
                        type="button"
                        onClick={() => setSelectedDate(d.dateStr)}
                        className={`min-h-[38px] rounded-lg border flex flex-col items-center justify-center leading-none transition-all cursor-pointer ${
                          isSelected
                            ? 'ring-2 ring-slate-900 shadow-sm z-10'
                            : 'hover:brightness-95'
                        } ${!d.inRange ? 'opacity-35' : ''}`}
                        style={{
                          backgroundColor: d.inRange ? `${rec.color}1c` : '#f1f5f9',
                          borderColor: isSelected ? rec.color : d.inRange ? `${rec.color}55` : '#e2e8f0',
                        }}
                      >
                        <span className="text-[10px] font-semibold text-slate-600 tabular-nums">
                          {d.dayNum}
                        </span>
                        <span
                          className="text-[11px] font-black font-mono tabular-nums mt-0.5"
                          style={{ color: d.inRange ? rec.color : '#94a3b8' }}
                        >
                          {rec.aqi}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {/* 当日六项实测详情卡（与桌面端 ECharts Tooltip 100% 字段一致） */}
                {resolvedSelectedDay ? (
                  <div className="rounded-xl bg-white border border-slate-200/90 p-3 space-y-2.5 shadow-2xs">
                    <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-100">
                      <div className="flex items-center space-x-2 min-w-0">
                        <span className="font-bold text-sm text-slate-900 tabular-nums">
                          {resolvedSelectedDay.date}
                        </span>
                        {selectedWeekday && (
                          <span className="text-xs text-slate-500 font-medium">{selectedWeekday}</span>
                        )}
                      </div>
                      <span
                        className="text-xs px-2 py-0.5 rounded-full font-bold shrink-0"
                        style={{
                          backgroundColor: `${resolvedSelectedDay.color}18`,
                          color: resolvedSelectedDay.color,
                        }}
                      >
                        {resolvedSelectedDay.level}
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-baseline space-x-1.5">
                        <span className="text-slate-500 text-[11px]">
                          {onlyPm25 ? 'PM2.5 IAQI (单项)' : 'AQI 指数'}
                        </span>
                        <span
                          className="text-lg font-black tabular-nums"
                          style={{ color: resolvedSelectedDay.color }}
                        >
                          {resolvedSelectedDay.aqi}
                        </span>
                      </div>
                      <div className="text-right min-w-0 truncate">
                        <span className="text-slate-400 text-[11px] mr-1">
                          {onlyPm25 ? '关注指标' : '首要污染物'}:
                        </span>
                        <span className="font-semibold text-slate-700 text-xs">
                          {onlyPm25
                            ? 'PM2.5 (细颗粒物)'
                            : resolvedSelectedDay.aqi <= 50
                            ? '无 (空气清洁)'
                            : resolvedSelectedDay.primaryPollutantName ||
                              resolvedSelectedDay.primaryPollutant.toUpperCase()}
                        </span>
                      </div>
                    </div>

                    <div className="grid grid-cols-3 gap-1.5 bg-slate-50/90 rounded-xl p-2 border border-slate-100 text-xs">
                      <div
                        className={`rounded-lg px-2 py-1.5 ${
                          onlyPm25 ? 'bg-sky-50 border border-sky-200/80' : 'bg-white border border-slate-100'
                        }`}
                      >
                        <div className={`text-[10px] ${onlyPm25 ? 'text-sky-700 font-bold' : 'text-slate-400'}`}>
                          PM2.5
                        </div>
                        <div className="mt-0.5">{formatMetric(resolvedSelectedDay.pm25)}</div>
                      </div>
                      <div className="rounded-lg px-2 py-1.5 bg-white border border-slate-100">
                        <div className="text-[10px] text-slate-400">PM10</div>
                        <div className="mt-0.5">{formatMetric(resolvedSelectedDay.pm10)}</div>
                      </div>
                      <div className="rounded-lg px-2 py-1.5 bg-white border border-slate-100">
                        <div className="text-[10px] text-slate-400">O₃</div>
                        <div className="mt-0.5">{formatMetric(resolvedSelectedDay.o3)}</div>
                      </div>
                      <div className="rounded-lg px-2 py-1.5 bg-white border border-slate-100">
                        <div className="text-[10px] text-slate-400">NO₂</div>
                        <div className="mt-0.5">{formatMetric(resolvedSelectedDay.no2)}</div>
                      </div>
                      <div className="rounded-lg px-2 py-1.5 bg-white border border-slate-100">
                        <div className="text-[10px] text-slate-400">SO₂</div>
                        <div className="mt-0.5">{formatMetric(resolvedSelectedDay.so2)}</div>
                      </div>
                      <div className="rounded-lg px-2 py-1.5 bg-white border border-slate-100">
                        <div className="text-[10px] text-slate-400">CO</div>
                        <div className="mt-0.5">{formatMetric(resolvedSelectedDay.co, 'mg/m³')}</div>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="text-center text-xs text-slate-400 py-2">
                    该月份暂无官方逐日实测数据
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
