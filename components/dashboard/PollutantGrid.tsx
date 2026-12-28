'use client';

import React from 'react';
import Link from 'next/link';
import { Activity } from 'lucide-react';
import { getCNEvaluation, getUSEvaluation } from '@/lib/aqi-calculator';
import type { IAQIValues, StandardType } from '@/lib/types';

export interface PollutantCardItem {
  key: keyof IAQIValues;
  name: string;
  val: number | undefined;
  unit: string;
  max: number;
  limit: number;
  label: string;
  limitTitle: string;
  color: string;
}

interface PollutantGridProps {
  cityId: string;
  pollutantCards: PollutantCardItem[];
  activeIAQI: IAQIValues;
  standard: StandardType;
}

export const PollutantGrid: React.FC<PollutantGridProps> = ({
  cityId,
  pollutantCards,
  activeIAQI,
  standard,
}) => {
  return (
    <div className="lg:col-span-7 glass-panel rounded-2xl p-4 sm:p-6 flex flex-col justify-between min-w-0">
      <div className="min-w-0">
        <div className="flex items-center justify-between gap-2 mb-3.5 sm:mb-4">
          <div className="flex items-center space-x-2 min-w-0">
            <Activity className="w-4 h-4 text-sky-600 shrink-0" />
            <h3 className="text-sm sm:text-base font-bold text-slate-900 truncate">
              六大主要空气污染物浓度
            </h3>
          </div>
          <Link
            href={`/history?city=${cityId}`}
            className="text-xs text-sky-600 hover:text-sky-700 hover:underline font-semibold shrink-0 whitespace-nowrap"
          >
            历史数据
          </Link>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 sm:gap-3.5">
          {pollutantCards.map((item) => {
            const val = typeof item.val === 'number' && Number.isFinite(item.val) ? item.val : 0;
            const percent = Math.min(100, Math.round((val / item.max) * 100));
            const itemIAQI = activeIAQI[item.key];
            const hasIAQI = typeof itemIAQI === 'number' && Number.isFinite(itemIAQI) && itemIAQI > 0;
            const itemEval = hasIAQI
              ? standard === 'CN'
                ? getCNEvaluation(itemIAQI, item.key)
                : getUSEvaluation(itemIAQI, item.key)
              : null;
            const isSafe = val > 0 && val <= item.limit;
            const badgeText = itemEval ? itemEval.level : isSafe ? '优' : '偏高';
            // 严守 DESIGN.md §1.2：直接使用官方标准色 itemEval.color，杜绝手写 6 档 Tailwind 硬编码色板
            const badgeColor = itemEval ? itemEval.color : isSafe ? '#10b981' : '#eab308';

            return (
              <div
                key={item.key}
                className="min-w-0 p-3 sm:p-4 rounded-xl bg-slate-50/90 border border-slate-200/80 flex flex-col justify-between hover:border-slate-300 hover:shadow-xs transition-all shadow-2xs"
              >
                <div className="min-w-0">
                  <div className="flex items-center justify-between gap-1 text-xs text-slate-600 mb-2 sm:mb-2.5 min-w-0">
                    <span className="font-bold text-slate-800 text-xs sm:text-[13px] truncate min-w-0">
                      {item.name}
                    </span>
                    {hasIAQI && (
                      <span
                        translate="no"
                        className="text-[10px] sm:text-[11px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-slate-200/80 text-slate-700 font-bold shrink-0"
                        title="单项空气质量分指数 (IAQI)"
                      >
                        IAQI {itemIAQI}
                      </span>
                    )}
                  </div>
                  <div className="flex items-baseline justify-between gap-1 min-w-0">
                    <span className="text-xl sm:text-2xl md:text-3xl font-black text-slate-900 tracking-tight tabular-nums truncate">
                      {val > 0 ? val : '--'}
                    </span>
                    <span
                      translate="no"
                      className="text-xs sm:text-sm text-slate-500 font-semibold shrink-0"
                    >
                      {item.unit}
                    </span>
                  </div>
                </div>

                <div className="mt-2.5 sm:mt-3 pt-2 border-t border-slate-200/50 min-w-0">
                  <div className="w-full bg-slate-200/80 rounded-full h-1.5 overflow-hidden mb-1 sm:mb-1.5">
                    <div
                      className="h-full rounded-full transition-all duration-500"
                      style={{
                        width: `${percent}%`,
                        backgroundColor: itemEval ? itemEval.color : item.color,
                      }}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-1 text-[11px] sm:text-xs text-slate-500 font-mono min-w-0">
                    <span
                      className="font-medium text-slate-600 truncate min-w-0"
                      title={item.limitTitle}
                    >
                      {item.label}
                    </span>
                    {val > 0 && (
                      <span
                        className="text-[11px] sm:text-xs font-bold px-1.5 py-0.5 rounded whitespace-nowrap shrink-0"
                        style={{
                          backgroundColor: `${badgeColor}15`,
                          color: badgeColor,
                          border: `1px solid ${badgeColor}35`,
                        }}
                      >
                        {badgeText}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
