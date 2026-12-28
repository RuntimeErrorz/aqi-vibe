'use client';

import React from 'react';

export interface AqiBadgeProps {
  aqi: number;
  level: string;
  color: string;
  highlight?: boolean;
  title?: string;
  size?: 'sm' | 'md';
  className?: string;
}

/**
 * 全站统一的 AQI 数值 + 等级色标原语
 * 颜色严格来源于 evaluateAQI() 官方标准色，确保与地图、仪表盘 100% 同色。
 */
export const AqiBadge: React.FC<AqiBadgeProps> = ({
  aqi,
  level,
  color,
  highlight = false,
  title,
  size = 'sm',
  className = '',
}) => {
  const valueClass =
    size === 'md'
      ? 'text-base sm:text-lg font-black leading-none tabular-nums'
      : 'text-[15px] font-black leading-none tabular-nums';

  const pillClass =
    size === 'md'
      ? 'h-6 px-2 text-xs rounded-md font-bold leading-none inline-flex items-center whitespace-nowrap shrink-0'
      : 'h-5 px-1.5 text-[11px] rounded-md font-bold leading-none inline-flex items-center whitespace-nowrap shrink-0';

  const hasValidAqi = typeof aqi === 'number' && Number.isFinite(aqi) && aqi > 0;

  return (
    <div title={title} className={`inline-flex items-center gap-1.5 shrink-0 ${className}`}>
      <span className={`${valueClass} ${highlight ? 'text-sky-700' : 'text-slate-900'}`}>
        {hasValidAqi ? aqi : '--'}
      </span>
      <span
        className={pillClass}
        style={{
          backgroundColor: `${color}15`,
          color,
          border: `1px solid ${color}35`,
        }}
      >
        {level}
      </span>
    </div>
  );
};
