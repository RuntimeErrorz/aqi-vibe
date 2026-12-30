import React, { useEffect, useState, useMemo, useRef, useCallback } from 'react';
import { ResponsiveEChart, type ResponsiveEChartHandle } from './ResponsiveEChart';
import {
  Calendar,
  RotateCcw,
  Loader2,
  Sparkles,
  Leaf,
  Flame,
} from 'lucide-react';
import { StandardType, CalendarHeatmapDay } from '@/lib/types';
import { escapeHtml } from '@/lib/utils/common';
import { PaginationJumper } from './PaginationJumper';
import { MobileCalendarHeatmap } from './MobileCalendarHeatmap';
import { AqiBadge, PageSizeSelect, RankNumber, RankingListShell, SegmentedControl } from './ui';

interface CalendarHeatmapProps {
  data: CalendarHeatmapDay[];
  year: number;
  standard: StandardType;
  onlyPm25?: boolean;
  cityName?: string;
  loadingDaily?: boolean;
  availableYears?: number[];
}

function formatDateMeta(dateStr: string) {
  const parts = dateStr.split('-');
  const monthStr = parts[1] || '01';
  const dayStr = parts[2] || '01';
  const dateObj = new Date(dateStr + 'T00:00:00');
  const weekDays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const weekDay = !isNaN(dateObj.getTime()) ? weekDays[dateObj.getDay()] : '';
  const monthNum = parseInt(monthStr, 10);
  let season = '春季';
  if (monthNum >= 3 && monthNum <= 5) season = '春季';
  else if (monthNum >= 6 && monthNum <= 8) season = '夏季';
  else if (monthNum >= 9 && monthNum <= 11) season = '秋季';
  else season = '冬季';

  return {
    monthDay: `${monthStr}月${dayStr}日`,
    weekDay,
    season,
  };
}

export const CalendarHeatmap: React.FC<CalendarHeatmapProps> = ({
  data,
  year,
  standard,
  onlyPm25 = false,
  cityName,
  loadingDaily = false,
  availableYears,
}) => {
  const [isDesktopHeatmap, setIsDesktopHeatmap] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 1024px)').matches : true
  );
  const [filterRange, setFilterRange] = useState<[number, number]>([0, 300]);
  const [activeThumb, setActiveThumb] = useState<'min' | 'max' | null>(null);
  const echartsRef = useRef<ResponsiveEChartHandle>(null);
  const sliderTrackRef = useRef<HTMLDivElement>(null);

  const [pageSize, setPageSize] = useState<number>(5);
  const [bestPage, setBestPage] = useState<number>(1);
  const [worstPage, setWorstPage] = useState<number>(1);
  const [narrowRankTab, setNarrowRankTab] = useState<'best' | 'worst'>('best');

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const syncViewport = () => setIsDesktopHeatmap(mq.matches);
    syncViewport();
    mq.addEventListener('change', syncViewport);
    return () => mq.removeEventListener('change', syncViewport);
  }, []);

  // 当年份、城市、页面大小、口径或数据变化时，重置分页到第 1 页
  useEffect(() => {
    setBestPage(1);
    setWorstPage(1);
  }, [year, cityName, pageSize, standard, onlyPm25, data]);

  // 当年份、城市、标准切换时，重置上下限为 [0, 300]（由 option.visualMap.range 单通道驱动 ECharts，避免双重更新）
  useEffect(() => {
    setFilterRange([0, 300]);
  }, [year, cityName, standard]);

  // 建立 O(1) 日期索引字典，避免鼠标移动时遍历大数组
  const dataMap = useMemo(() => {
    const map = new Map<string, CalendarHeatmapDay>();
    for (const item of data) {
      map.set(item.date, item);
    }
    return map;
  }, [data]);

  // 过滤有效数据（严格 aqi > 0，统一总天数、区间筛选与极值榜统计口径）
  const validDays = useMemo(() => {
    return data.filter((d) => d && typeof d.aqi === 'number' && Number.isFinite(d.aqi) && d.aqi > 0);
  }, [data]);

  // 格式化为 ECharts calendar 系列数据: [date, aqi]
  const seriesData = useMemo(() => {
    return validDays.map((d) => [d.date, d.aqi]);
  }, [validDays]);

  // 统计有效在册总天数
  const totalDays = validDays.length;

  // 客观计算实测覆盖分母（绝不用 totalDays / totalDays 恒等 100% 掩盖缺测）：
  // - 已完结年份：分母为当年真实自然日总数（365 / 366）；
  // - 进行中当年：分母为 1 月 1 日至最新归档日之间的自然日总数。
  const coverageMeta = useMemo(() => {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    const daysInYear = isLeap ? 366 : 365;
    const currentYear = new Date().getFullYear();

    let latestDateStr = '';
    for (const d of validDays) {
      if (d.date > latestDateStr) latestDateStr = d.date;
    }

    const isInProgressYear = year >= currentYear && latestDateStr.length === 10;
    let expectedDays = daysInYear;
    if (isInProgressYear) {
      const startMs = Date.UTC(year, 0, 1);
      const [yy, mm, dd] = latestDateStr.split('-').map(Number);
      const endMs = Date.UTC(yy, mm - 1, dd);
      const elapsed = Math.floor((endMs - startMs) / 86_400_000) + 1;
      expectedDays = Math.max(totalDays, Math.min(daysInYear, elapsed));
    }

    const missingDays = Math.max(0, expectedDays - totalDays);
    const pct =
      expectedDays > 0
        ? missingDays === 0
          ? '100'
          : ((totalDays / expectedDays) * 100).toFixed(1)
        : '0.0';
    const label = isInProgressYear
      ? `截至 ${latestDateStr.slice(5).replace('-', '/')}:`
      : '全年实测:';
    const title = isInProgressYear
      ? `统计区间 ${year}-01-01 ~ ${latestDateStr}（共 ${expectedDays} 天，有效实测 ${totalDays} 天${
          missingDays > 0 ? `，缺测 ${missingDays} 天` : '，无缺测'
        }）`
      : `${year} 全年共 ${expectedDays} 天，有效实测 ${totalDays} 天${
          missingDays > 0 ? `，缺测 ${missingDays} 天` : '，全勤无缺测'
        }`;

    return { expectedDays, missingDays, pct, label, title, latestDateStr };
  }, [year, validDays, totalDays]);

  // 计算落在当前 visualMap 上下限区间内的天数与占比
  const { matchedDays, isFiltered } = useMemo(() => {
    const isMinAtEdge = filterRange[0] <= 0;
    const isMaxAtEdge = filterRange[1] >= 300;
    const filtered = !isMinAtEdge || !isMaxAtEdge;

    if (!filtered) {
      return { matchedDays: totalDays, isFiltered: false };
    }

    const count = validDays.filter((d) => {
      const matchMin = isMinAtEdge ? true : d.aqi >= filterRange[0];
      const matchMax = isMaxAtEdge ? true : d.aqi <= filterRange[1];
      return matchMin && matchMax;
    }).length;

    return { matchedDays: count, isFiltered: true };
  }, [validDays, filterRange, totalDays]);

  const percentage = useMemo(() => {
    if (totalDays === 0) return '0.0';
    return ((matchedDays / totalDays) * 100).toFixed(1);
  }, [matchedDays, totalDays]);

  // 生成当前区间显示文本
  const rangeLabel = useMemo(() => {
    const min = filterRange[0];
    const max = filterRange[1];
    if (min <= 0 && max < 300) {
      return `AQI 0 ~ ${max}`;
    }
    if (min > 0 && max >= 300) {
      return `AQI ${min} ~ 300+`;
    }
    return `AQI ${min} ~ ${max}`;
  }, [filterRange]);

  // 天气最好 (最清新) 排序：AQI 升序，相同按 PM2.5 升序（缺失 PM2.5 一律沉底，严守 AGENTS.md §10.4）
  const bestDays = useMemo(() => {
    return [...validDays].sort((a, b) => {
      if (a.aqi !== b.aqi) return a.aqi - b.aqi;
      const aHas = typeof a.pm25 === 'number' && Number.isFinite(a.pm25) && a.pm25 > 0;
      const bHas = typeof b.pm25 === 'number' && Number.isFinite(b.pm25) && b.pm25 > 0;
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (!aHas && !bHas) return 0;
      return (a.pm25 as number) - (b.pm25 as number);
    });
  }, [validDays]);

  // 天气最差 (污染最重) 排序：AQI 降序，相同按 PM2.5 降序（缺失 PM2.5 一律沉底）
  const worstDays = useMemo(() => {
    return [...validDays].sort((a, b) => {
      if (a.aqi !== b.aqi) return b.aqi - a.aqi;
      const aHas = typeof a.pm25 === 'number' && Number.isFinite(a.pm25) && a.pm25 > 0;
      const bHas = typeof b.pm25 === 'number' && Number.isFinite(b.pm25) && b.pm25 > 0;
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (!aHas && !bHas) return 0;
      return (b.pm25 as number) - (a.pm25 as number);
    });
  }, [validDays]);

  // 分页数据切片（安全夹紧页码，防筛选后空白）
  const bestTotalPages = Math.max(1, Math.ceil(bestDays.length / pageSize));
  const worstTotalPages = Math.max(1, Math.ceil(worstDays.length / pageSize));
  const safeBestPage = Math.min(bestPage, bestTotalPages);
  const safeWorstPage = Math.min(worstPage, worstTotalPages);

  const paginatedBest = useMemo(() => {
    const start = (safeBestPage - 1) * pageSize;
    return bestDays.slice(start, start + pageSize);
  }, [bestDays, safeBestPage, pageSize]);

  const paginatedWorst = useMemo(() => {
    const start = (safeWorstPage - 1) * pageSize;
    return worstDays.slice(start, start + pageSize);
  }, [worstDays, safeWorstPage, pageSize]);

  // 捕获 ECharts visualMap 上下限拖拽变动事件
  const handleRangeChange = useCallback((params: any) => {
    if (!params) return;
    let rawMin: number | undefined;
    let rawMax: number | undefined;

    if (Array.isArray(params.selected) && params.selected.length >= 2) {
      rawMin = params.selected[0];
      rawMax = params.selected[1];
    } else if (Array.isArray(params.range) && params.range.length >= 2) {
      rawMin = params.range[0];
      rawMax = params.range[1];
    } else if (typeof params.min === 'number' && typeof params.max === 'number') {
      rawMin = params.min;
      rawMax = params.max;
    }

    if (rawMin !== undefined && rawMax !== undefined) {
      const min = Math.max(0, Math.min(rawMin, rawMax));
      const max = Math.max(min, Math.max(rawMin, rawMax));
      setFilterRange([Math.round(min), Math.round(max)]);
    }
  }, []);

  // 重置筛选区间为全量 0 ~ 300
  const handleResetRange = useCallback(() => {
    setFilterRange([0, 300]);
  }, []);

  // 根据数值更新区间（纯状态更新，零副作用，由 option.visualMap.range 单次同步 ECharts）
  const updateRangeByVal = useCallback((val: number, thumb: 'min' | 'max') => {
    const clamped = Math.max(0, Math.min(300, Math.round(val)));
    setFilterRange((prev) => {
      if (thumb === 'min') {
        const nextMin = Math.min(clamped, prev[1]);
        return nextMin === prev[0] ? prev : [nextMin, prev[1]];
      }
      const nextMax = Math.max(clamped, prev[0]);
      return nextMax === prev[1] ? prev : [prev[0], nextMax];
    });
  }, []);

  const handleThumbKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>, thumb: 'min' | 'max') => {
      const step = e.shiftKey ? 20 : 5;
      const cur = thumb === 'min' ? filterRange[0] : filterRange[1];
      if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
        e.preventDefault();
        updateRangeByVal(cur - step, thumb);
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
        e.preventDefault();
        updateRangeByVal(cur + step, thumb);
      } else if (e.key === 'Home') {
        e.preventDefault();
        updateRangeByVal(0, thumb);
      } else if (e.key === 'End') {
        e.preventDefault();
        updateRangeByVal(300, thumb);
      }
    },
    [filterRange, updateRangeByVal]
  );

  // 点击轨道任意位置，智能就近吸附手柄 (告别点不到)
  const handleTrackPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!sliderTrackRef.current) return;
    const rect = sliderTrackRef.current.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const val = Math.round(ratio * 300);
    const distMin = Math.abs(val - filterRange[0]);
    const distMax = Math.abs(val - filterRange[1]);
    const thumb = distMin <= distMax ? 'min' : 'max';
    setActiveThumb(thumb);
    updateRangeByVal(val, thumb);
  }, [filterRange, updateRangeByVal]);

  // 拖动手柄手势处理 (Pointer Capture 全局捕获，28px 极大点击热区，100% 灵敏不脱手)
  const handleThumbPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>, thumb: 'min' | 'max') => {
    e.preventDefault();
    e.stopPropagation();
    setActiveThumb(thumb);
    const target = e.currentTarget;
    try {
      target.setPointerCapture(e.pointerId);
    } catch {}

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (!sliderTrackRef.current) return;
      const rect = sliderTrackRef.current.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (moveEvent.clientX - rect.left) / rect.width));
      const val = Math.round(ratio * 300);
      updateRangeByVal(val, thumb);
    };

    const onPointerUp = (upEvent: PointerEvent) => {
      try {
        target.releasePointerCapture(upEvent.pointerId);
      } catch {}
      target.removeEventListener('pointermove', onPointerMove);
      target.removeEventListener('pointerup', onPointerUp);
      target.removeEventListener('pointercancel', onPointerUp);
      setActiveThumb(null);
    };

    target.addEventListener('pointermove', onPointerMove);
    target.addEventListener('pointerup', onPointerUp);
    target.addEventListener('pointercancel', onPointerUp);
  }, [updateRangeByVal]);

  const getAqiColor = (aqi: number) => {
    if (aqi <= 50) return '#10b981';
    if (aqi <= 100) return '#eab308';
    if (aqi <= 150) return '#f97316';
    if (aqi <= 200) return '#ef4444';
    if (aqi <= 300) return '#8b5cf6';
    return '#7f1d1d';
  };

  const onEvents = useMemo(
    () => ({
      datarangeselected: handleRangeChange,
      dataRangeSelected: handleRangeChange,
      selectdatarange: handleRangeChange,
      selectDataRange: handleRangeChange,
      visualmapselected: handleRangeChange,
      visualMapSelected: handleRangeChange,
    }),
    [handleRangeChange]
  );

  const option = useMemo(() => {
    return {
      backgroundColor: 'transparent',
      tooltip: {
        show: true,
        trigger: 'item',
        appendToBody: true,
        confine: false,
        extraCssText: 'pointer-events: none; z-index: 30; box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.15), 0 8px 10px -6px rgba(0, 0, 0, 0.1); border-radius: 8px;',
        position: (
          point: [number, number],
          params: any,
          dom: any,
          rect: any,
          size: { contentSize: [number, number]; viewSize: [number, number] }
        ) => {
          const [x, y] = point;
          const [boxWidth, boxHeight] = size?.contentSize || [220, 135];

          // 1. 水平居中于鼠标悬停的方格，并在视口左右边界内安全夹紧（防止移动端左右边缘截断）
          let posX = x - boxWidth / 2;

          // 2. 垂直方向：浮于方格正上方 12px，彻底避免遮挡鼠标与方格
          let posY = y - boxHeight - 12;

          if (typeof window !== 'undefined') {
            try {
              const chartDom = echartsRef.current?.getEchartsInstance()?.getDom();
              if (chartDom) {
                const chartRect = chartDom.getBoundingClientRect();
                const minPosX = 8 - chartRect.left;
                const maxPosX = window.innerWidth - boxWidth - 8 - chartRect.left;
                if (maxPosX >= minPosX) {
                  posX = Math.max(minPosX, Math.min(maxPosX, posX));
                }
                // 预留顶栏高度 (64px) + 8px 安全间距，防止顶部悬停时弹出层滑入吸顶导航栏后方
                if (chartRect.top + posY < 72) {
                  posY = y + 22;
                }
              }
            } catch {}
          }

          return [posX, posY];
        },
        backgroundColor: '#ffffff',
        borderColor: '#e2e8f0',
        borderWidth: 1,
        padding: 0,
        shadowBlur: 14,
        shadowColor: 'rgba(0,0,0,0.12)',
        textStyle: { color: '#0f172a', fontSize: 12 },
        formatter: (p: any) => {
          const item = dataMap.get(p.value[0]);
          if (!item) return '';
          const isGood = item.aqi <= 50;
          const primaryText = isGood ? '无 (空气清洁)' : (item.primaryPollutantName || item.primaryPollutant.toUpperCase());

          const fmtVal = (val?: number, unit = 'μg/m³') =>
            val !== undefined && val !== null
              ? `${val} <span style="font-size:10px;color:#64748b;font-weight:normal;">${unit}</span>`
              : '<span style="color:#cbd5e1;">--</span>';

          return `
            <div style="font-size: 12px; line-height: 1.5; padding: 10px 12px; min-width: 220px; font-family: system-ui, -apple-system, sans-serif;">
              <div style="display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid #f1f5f9; padding-bottom: 6px; margin-bottom: 8px;">
                <span style="font-weight: 700; color: #0f172a; font-size: 13px;">${escapeHtml(item.date)}</span>
                <span style="font-size: 11px; padding: 1px 6px; border-radius: 9999px; background: ${item.color}20; color: ${item.color}; font-weight: 600;">
                  ${escapeHtml(item.level)}
                </span>
              </div>

              <div style="display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 4px;">
                <span style="color: #64748b; font-size: 11px;">${onlyPm25 ? 'PM2.5 IAQI (单项)' : 'AQI 指数'}</span>
                <span style="font-size: 16px; font-weight: 800; color: ${item.color};">${item.aqi}</span>
              </div>

              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; font-size: 11px;">
                <span style="color: #64748b;">${onlyPm25 ? '关注指标' : '首要污染物'}</span>
                <span style="font-weight: 600; color: #334155;">${onlyPm25 ? 'PM2.5 (细颗粒物)' : escapeHtml(primaryText)}</span>
              </div>

              <div style="background: #f8fafc; border-radius: 8px; padding: 6px 8px; border: 1px solid #f1f5f9;">
                <div style="font-size: 10px; font-weight: 600; color: #94a3b8; margin-bottom: 4px; text-transform: uppercase; letter-spacing: 0.5px;">六项实测浓度指标</div>
                <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 4px 10px; font-size: 11px;">
                  <div style="display: flex; justify-content: space-between; ${onlyPm25 ? 'background: #e0f2fe; padding: 1px 4px; border-radius: 4px;' : ''}">
                    <span style="color: ${onlyPm25 ? '#0369a1' : '#64748b'}; font-weight: ${onlyPm25 ? '700' : 'normal'};">PM2.5:</span>
                    <span style="font-weight: 700; color: ${onlyPm25 ? '#0284c7' : '#1e293b'};">${fmtVal(item.pm25)}</span>
                  </div>
                  <div style="display: flex; justify-content: space-between;">
                    <span style="color: #64748b;">PM10:</span>
                    <span style="font-weight: 600; color: #1e293b;">${fmtVal(item.pm10)}</span>
                  </div>
                  <div style="display: flex; justify-content: space-between;">
                    <span style="color: #64748b;">O₃:</span>
                    <span style="font-weight: 600; color: #1e293b;">${fmtVal(item.o3)}</span>
                  </div>
                  <div style="display: flex; justify-content: space-between;">
                    <span style="color: #64748b;">NO₂:</span>
                    <span style="font-weight: 600; color: #1e293b;">${fmtVal(item.no2)}</span>
                  </div>
                  <div style="display: flex; justify-content: space-between;">
                    <span style="color: #64748b;">SO₂:</span>
                    <span style="font-weight: 600; color: #1e293b;">${fmtVal(item.so2)}</span>
                  </div>
                  <div style="display: flex; justify-content: space-between;">
                    <span style="color: #64748b;">CO:</span>
                    <span style="font-weight: 600; color: #1e293b;">${fmtVal(item.co, 'mg/m³')}</span>
                  </div>
                </div>
              </div>
            </div>
          `;
        },
      },
      visualMap: {
        show: false,
        min: 0,
        max: 300,
        range: filterRange,
        calculable: true,
        realtime: true,
        hoverLink: false,
        orient: 'horizontal',
        left: 'center',
        bottom: 4,
        textStyle: { color: '#64748b', fontSize: 11 },
        inRange: {
          color: ['#10b981', '#eab308', '#f97316', '#ef4444', '#8b5cf6', '#7f1d1d'],
        },
        outOfRange: {
          color: '#e2e8f0',
          opacity: 0.25,
        },
      },
      calendar: {
        top: 18,
        left: 40,
        right: 30,
        cellSize: ['auto', 16],
        range: year.toString(),
        itemStyle: {
          color: '#f8fafc',
          borderWidth: 1.5,
          borderColor: '#ffffff',
        },
        splitLine: {
          show: true,
          lineStyle: {
            color: '#e2e8f0',
            width: 2,
            type: 'solid',
          },
        },
        yearLabel: { show: false },
        dayLabel: {
          firstDay: 1,
          nameMap: ['日', '一', '二', '三', '四', '五', '六'],
          color: '#94a3b8',
          fontSize: 10,
        },
        monthLabel: {
          nameMap: ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'],
          color: '#475569',
          fontSize: 11,
        },
      },
      series: {
        type: 'heatmap',
        coordinateSystem: 'calendar',
        data: seriesData,
      },
    };
  }, [dataMap, seriesData, year, onlyPm25, filterRange]);

  // 按用户要求规范命名：{城市名} {年份} 年 空气质量详情
  const titleText = cityName ? `${cityName} ${year} 年 空气质量详情` : `${year} 年 空气质量详情`;

  const renderDayRow = (
    item: CalendarHeatmapDay,
    index: number,
    isClean: boolean,
    currentPage: number
  ) => {
    const actualRank = (currentPage - 1) * pageSize + index + 1;
    const meta = formatDateMeta(item.date);

    return (
      <div
        key={item.date}
        className="px-3 py-2.5 hover:bg-slate-50/70 transition-colors space-y-1.5 group"
      >
        {/* 第一行：纯数字排名 + 日期/星期/季节（左） ｜ AQI 数值 + 等级标签（右） */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-baseline gap-2 min-w-0">
            <RankNumber rank={actualRank} tone={isClean ? 'good' : 'bad'} />
            <div className="flex items-center space-x-1.5 whitespace-nowrap min-w-0">
              <span className="font-bold text-sm text-slate-900 group-hover:text-sky-600 transition-colors shrink-0">
                {meta.monthDay}
              </span>
              <span className="text-[11px] font-medium text-slate-500 shrink-0">
                {meta.weekDay}
              </span>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-medium shrink-0 leading-none">
                {meta.season}
              </span>
            </div>
          </div>

          <AqiBadge aqi={item.aqi} level={item.level} color={item.color} />
        </div>

        {/* 第二行：满宽污染物实测明细（与日期左齐，最好/最差两榜展示口径完全一致） */}
        <div className="pl-7 flex items-center gap-x-3 gap-y-1 flex-wrap text-xs text-slate-400 leading-tight">
          <span className="whitespace-nowrap">
            PM2.5 <b className="text-slate-700 font-semibold tabular-nums">{item.pm25 ?? '--'}</b>
          </span>
          {item.pm10 !== undefined && (
            <span className="whitespace-nowrap">
              PM10 <b className="text-slate-700 font-semibold tabular-nums">{item.pm10}</b>
            </span>
          )}
          {item.o3 !== undefined && (
            <span className="whitespace-nowrap">
              O₃ <b className="text-slate-700 font-semibold tabular-nums">{item.o3}</b>
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div>
      {/* 1. 顶部标题、居中双端彩虹滑块、右侧天数统计 (三栏网格架构，滑块绝对居中，右侧宽度变动零干扰) */}
      <div className="grid grid-cols-1 lg:grid-cols-[1fr_auto_1fr] items-center gap-3 mb-2">
        {/* 左列：标题与实测状态 */}
        <div className="flex items-center space-x-2 shrink-0 min-w-0 justify-self-start">
          <Calendar className="w-4 h-4 text-sky-600 shrink-0" />
          <h3 className="text-sm sm:text-base font-bold text-slate-900 truncate">{titleText}</h3>
          {loadingDaily && (
            <span className="flex items-center space-x-1 text-sky-600 text-xs shrink-0 ml-1">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>同步中...</span>
            </span>
          )}
        </div>

        {/* 中列：居中的双端彩虹滑块 (在卡片水平正中心绝对居中，物理锁定，不受右侧任何宽度变动影响，拖拽零抖动) */}
        <div className="flex items-center justify-center justify-self-center">
          <div className="flex items-center space-x-2 bg-slate-50/90 hover:bg-slate-100/60 border border-slate-200/90 rounded-full px-3 py-1.5 shadow-2xs select-none transition-colors">
            <span className="text-[11px] font-bold text-slate-400 shrink-0">AQI:</span>
            <span
              className="font-mono text-[11px] font-bold text-slate-500 tabular-nums cursor-pointer hover:text-sky-600 transition-colors shrink-0"
              onClick={() => updateRangeByVal(0, 'min')}
              title="点击将左侧下限重置为 0"
            >
              0
            </span>
            <div
              ref={sliderTrackRef}
              className="relative w-36 sm:w-44 md:w-52 h-2 rounded-full cursor-pointer select-none touch-none shrink-0"
              style={{
                background:
                  'linear-gradient(to right, #10b981 0%, #eab308 20%, #f97316 40%, #ef4444 60%, #8b5cf6 80%, #7f1d1d 100%)',
              }}
              onPointerDown={handleTrackPointerDown}
              title="点击轨道或拖动左右手柄筛选日历 AQI 区间"
            >
              {/* 左侧非选中区间遮罩（拖动时零过渡与手柄 1:1 锁定，点击轨道/重置时平滑过渡） */}
              <div
                className={`absolute left-0 top-0 bottom-0 bg-slate-200/85 rounded-l-full pointer-events-none ${
                  activeThumb ? '' : 'transition-[width] duration-75'
                }`}
                style={{ width: `${(filterRange[0] / 300) * 100}%` }}
              />
              {/* 右侧非选中区间遮罩 */}
              <div
                className={`absolute right-0 top-0 bottom-0 bg-slate-200/85 rounded-r-full pointer-events-none ${
                  activeThumb ? '' : 'transition-[width] duration-75'
                }`}
                style={{ width: `${100 - (filterRange[1] / 300) * 100}%` }}
              />

              {/* 左滑块 (Min Thumb) - 带有 28px 透明外围热区，100% 灵敏，支持方向键无障碍调节 */}
              <div
                role="slider"
                aria-label="AQI 筛选下限"
                aria-valuemin={0}
                aria-valuemax={300}
                aria-valuenow={filterRange[0]}
                tabIndex={0}
                className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-7 h-7 flex items-center justify-center cursor-ew-resize touch-none focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 rounded-full"
                style={{
                  left: `${(filterRange[0] / 300) * 100}%`,
                  zIndex: activeThumb === 'min' ? 30 : 20,
                }}
                onPointerDown={(e) => handleThumbPointerDown(e, 'min')}
                onKeyDown={(e) => handleThumbKeyDown(e, 'min')}
                title={`当前下限: AQI ${filterRange[0]} (可左右拖动、方向键微调或点击轨道)`}
              >
                {activeThumb === 'min' && (
                  <div className="absolute -top-6 left-1/2 -translate-x-1/2 px-1.5 py-0.5 bg-slate-900 text-white text-[10px] font-bold rounded shadow pointer-events-none tabular-nums whitespace-nowrap">
                    {filterRange[0]}
                  </div>
                )}
                <div
                  className="w-2.5 h-4 rounded-full bg-white shadow-md border-2 transition-transform hover:scale-110 active:scale-125 pointer-events-none"
                  style={{ borderColor: getAqiColor(filterRange[0]) }}
                />
              </div>

              {/* 右滑块 (Max Thumb) - 带有 28px 透明外围热区，100% 灵敏，支持方向键无障碍调节 */}
              <div
                role="slider"
                aria-label="AQI 筛选上限"
                aria-valuemin={0}
                aria-valuemax={300}
                aria-valuenow={filterRange[1]}
                tabIndex={0}
                className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-7 h-7 flex items-center justify-center cursor-ew-resize touch-none focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 rounded-full"
                style={{
                  left: `${(filterRange[1] / 300) * 100}%`,
                  zIndex: activeThumb === 'max' ? 30 : 20,
                }}
                onPointerDown={(e) => handleThumbPointerDown(e, 'max')}
                onKeyDown={(e) => handleThumbKeyDown(e, 'max')}
                title={`当前上限: AQI ${filterRange[1]} (可左右拖动、方向键微调或点击轨道)`}
              >
                {activeThumb === 'max' && (
                  <div className="absolute -top-6 left-1/2 -translate-x-1/2 px-1.5 py-0.5 bg-slate-900 text-white text-[10px] font-bold rounded shadow pointer-events-none tabular-nums whitespace-nowrap">
                    {filterRange[1]}
                  </div>
                )}
                <div
                  className="w-2.5 h-4 rounded-full bg-white shadow-md border-2 transition-transform hover:scale-110 active:scale-125 pointer-events-none"
                  style={{ borderColor: getAqiColor(filterRange[1]) }}
                />
              </div>
            </div>
            <span
              className="font-mono text-[11px] font-bold text-slate-500 tabular-nums cursor-pointer hover:text-sky-600 transition-colors shrink-0"
              onClick={() => updateRangeByVal(300, 'max')}
              title="点击将右侧上限重置为 300"
            >
              300
            </span>
          </div>
        </div>

        {/* 右列：天数统计徽标 (桌面靠右对齐，移动端紧凑居中胶囊，杜绝多余留白拉伸) */}
        <div className="flex items-center justify-self-center lg:justify-self-end text-xs shrink-0 justify-center">
          {totalDays > 0 &&
            (isFiltered ? (
              <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-sky-50 text-sky-700 border border-sky-200/80 font-medium transition-all shadow-2xs lg:min-w-[220px] lg:justify-between">
                <span className="text-slate-500 font-mono text-[11px] tabular-nums shrink-0">{rangeLabel}:</span>
                <span className="font-extrabold text-sky-800 font-mono tabular-nums shrink-0">{matchedDays} 天</span>
                <span className="text-slate-400 text-[11px] font-mono tabular-nums shrink-0">/ {totalDays} 天</span>
                <span className="px-1.5 py-0.5 rounded-md bg-sky-100 text-sky-700 text-[11px] font-bold font-mono tabular-nums shrink-0">
                  {percentage}%
                </span>
                <button
                  type="button"
                  onClick={handleResetRange}
                  title="重置区间为全量 0 ~ 300"
                  className="text-slate-400 hover:text-sky-600 transition-colors flex items-center cursor-pointer p-0.5 shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <div
                title={coverageMeta.title}
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-slate-100/90 text-slate-600 font-medium lg:min-w-[220px] lg:justify-between"
              >
                <span className="text-slate-500 font-mono text-[11px] shrink-0">{coverageMeta.label}</span>
                <span className="font-extrabold text-slate-800 font-mono tabular-nums shrink-0">{totalDays} 天</span>
                <span className="text-slate-400 text-[11px] font-mono tabular-nums shrink-0">
                  / {coverageMeta.expectedDays} 天
                </span>
                <span
                  className={`px-1.5 py-0.5 rounded-md text-[11px] font-bold font-mono tabular-nums shrink-0 ${
                    coverageMeta.missingDays > 0
                      ? 'bg-amber-100/90 text-amber-800'
                      : 'bg-slate-200/80 text-slate-700'
                  }`}
                >
                  {coverageMeta.pct}%
                </span>
                <span className="hidden lg:inline-block w-3.5 h-3.5 invisible shrink-0" />
              </div>
            ))}
        </div>
      </div>

      {/* 2. 365 天日历矩阵热力全景图：桌面端 53 周 ECharts 全景，移动端 12 月季度矩阵 + 点击内联展开逐日六项详情 */}
      {loadingDaily && totalDays === 0 ? (
        <div className="space-y-2.5 py-2 animate-pulse">
          <div className="h-[142px] w-full rounded-xl bg-slate-50/90 border border-slate-100 p-3 flex flex-col justify-between">
            <div className="flex justify-between px-4">
              {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((m) => (
                <div key={m} className="h-2.5 w-5 bg-slate-200/80 rounded" />
              ))}
            </div>
            <div className="grid grid-cols-12 gap-1.5 flex-1 py-2">
              {Array.from({ length: 48 }).map((_, idx) => (
                <div key={idx} className="rounded-sm bg-slate-200/60 h-full" />
              ))}
            </div>
          </div>
        </div>
      ) : totalDays > 0 ? (
        isDesktopHeatmap ? (
          <div className="w-full overflow-x-auto pb-1 custom-scrollbar">
            <ResponsiveEChart
              ref={echartsRef}
              option={option}
              containerClassName="min-w-[760px] h-[142px]"
              confineTooltip={false}
              notMerge={false}
              lazyUpdate={true}
              shouldSetOption={(prevProps, currentProps) => prevProps.option !== currentProps.option}
              onEvents={onEvents}
            />
          </div>
        ) : (
          <MobileCalendarHeatmap
            dataMap={dataMap}
            year={year}
            onlyPm25={onlyPm25}
            filterRange={filterRange}
            isFiltered={isFiltered}
            latestDateStr={coverageMeta.latestDateStr}
          />
        )
      ) : (
        <div className="h-44 flex flex-col items-center justify-center text-slate-400 text-sm space-y-2">
          <Calendar className="w-8 h-8 text-slate-300" />
          <p>该城市在 {year} 年度暂无官方逐日实测归档记录</p>
          {availableYears && availableYears.length > 0 && (
            <p className="text-xs text-slate-400">
              请在上方下拉菜单中切换到该城市有实测记录的年份 ({availableYears.join(', ')})
            </p>
          )}
        </div>
      )}

      {/* 3. 年度空气质量极值天气排行：窄容器全宽 Tab 切换 + 宽容器双栏并列对比（与实时排行交互统一） */}
      {totalDays > 0 && (
        <div className="@container mt-3 pt-3 border-t border-slate-200/80 space-y-3">
          {/* 排行模块控制头部：标题与每页条数选择 */}
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center space-x-2 min-w-0">
              <Sparkles className="w-4 h-4 text-amber-500 shrink-0" />
              <h4 className="text-sm sm:text-base font-bold text-slate-900 tracking-tight truncate">
                年度空气质量排行
              </h4>
            </div>

            {/* 每页条数下拉 */}
            <PageSizeSelect
              value={pageSize}
              options={[5, 10, 20]}
              unit="天"
              onChange={setPageSize}
            />
          </div>

          {/* 窄容器 (< 600px) 最好 / 最差 全宽切换栏（内置极值 AQI，此时隐藏列表内重复标题） */}
          <div className="@[600px]:hidden">
            <SegmentedControl
              value={narrowRankTab}
              onChange={setNarrowRankTab}
              fullWidth
              options={[
                {
                  value: 'best',
                  icon: <Leaf className="w-3.5 h-3.5 shrink-0" />,
                  activeTone: 'good',
                  label: (
                    <span className="inline-flex items-center gap-1 tabular-nums">
                      <span className="hidden @[400px]:inline">空气质量最好</span>
                      <span className="@[400px]:hidden">最好</span>
                      <span className="opacity-75 font-semibold">
                        · {bestDays[0]?.aqi ?? '--'}
                      </span>
                    </span>
                  ),
                },
                {
                  value: 'worst',
                  icon: <Flame className="w-3.5 h-3.5 shrink-0" />,
                  activeTone: 'bad',
                  label: (
                    <span className="inline-flex items-center gap-1 tabular-nums">
                      <span className="hidden @[400px]:inline">空气质量最差</span>
                      <span className="@[400px]:hidden">最差</span>
                      <span className="opacity-75 font-semibold">
                        · {worstDays[0]?.aqi ?? '--'}
                      </span>
                    </span>
                  ),
                },
              ]}
            />
          </div>

          {/* 并列对比视图 (宽容器 >= 600px 双栏并列；窄容器按上方 Tab 展示单栏) */}
          <div className="grid grid-cols-1 @[600px]:grid-cols-2 gap-4 lg:gap-6">
            {/* 左栏：空气质量最好 */}
            <RankingListShell
              tone="good"
              className={narrowRankTab === 'best' ? 'flex' : 'hidden @[600px]:flex'}
              headerVisibilityClass="hidden @[600px]:flex"
              header={
                <div className="flex items-center space-x-1.5 min-w-0">
                  <Leaf className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span className="font-bold text-xs sm:text-sm text-slate-900 truncate">
                    空气质量最好
                  </span>
                  <span className="text-[10px] text-emerald-700 font-bold bg-emerald-100/80 px-1.5 py-0.5 rounded shrink-0 tabular-nums">
                    最低 AQI {bestDays[0]?.aqi ?? '--'}
                  </span>
                </div>
              }
              footer={
                bestTotalPages > 1 ? (
                  <PaginationJumper
                    currentPage={bestPage}
                    totalPages={bestTotalPages}
                    onPageChange={setBestPage}
                    compact={true}
                  />
                ) : undefined
              }
            >
              {paginatedBest.map((item, idx) => renderDayRow(item, idx, true, bestPage))}
            </RankingListShell>

            {/* 右栏：空气质量最差 */}
            <RankingListShell
              tone="bad"
              className={narrowRankTab === 'worst' ? 'flex' : 'hidden @[600px]:flex'}
              headerVisibilityClass="hidden @[600px]:flex"
              header={
                <div className="flex items-center space-x-1.5 min-w-0">
                  <Flame className="w-4 h-4 text-rose-500 shrink-0" />
                  <span className="font-bold text-xs sm:text-sm text-slate-900 truncate">
                    空气质量最差
                  </span>
                  <span className="text-[10px] text-rose-700 font-bold bg-rose-100/80 px-1.5 py-0.5 rounded shrink-0 tabular-nums">
                    最高 AQI {worstDays[0]?.aqi ?? '--'}
                  </span>
                </div>
              }
              footer={
                worstTotalPages > 1 ? (
                  <PaginationJumper
                    currentPage={worstPage}
                    totalPages={worstTotalPages}
                    onPageChange={setWorstPage}
                    compact={true}
                  />
                ) : undefined
              }
            >
              {paginatedWorst.map((item, idx) => renderDayRow(item, idx, false, worstPage))}
            </RankingListShell>
          </div>
        </div>
      )}
    </div>
  );
};
