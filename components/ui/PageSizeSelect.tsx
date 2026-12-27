'use client';

import React from 'react';

export interface PageSizeSelectProps {
  value: number;
  options: number[];
  unit?: string;
  onChange: (value: number) => void;
  className?: string;
}

/**
 * 全站统一的每页条数选择器原语（固定放置于模块标题栏右侧）
 */
export const PageSizeSelect: React.FC<PageSizeSelectProps> = ({
  value,
  options,
  unit = '条',
  onChange,
  className = '',
}) => {
  return (
    <select
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
      aria-label="设置每页显示数量"
      title="设置每页显示数量"
      className={`h-8 px-2.5 rounded-xl bg-slate-50 hover:bg-slate-100 border border-slate-200 text-xs text-slate-700 font-semibold focus:outline-none focus:border-sky-500 shadow-2xs cursor-pointer whitespace-nowrap transition-colors ${className}`}
    >
      {options.map((opt) => (
        <option key={opt} value={opt}>
          {opt}
          {unit}/页
        </option>
      ))}
    </select>
  );
};
