import React from 'react';

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  activeTone?: 'brand' | 'good' | 'bad';
  title?: string;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  options: Array<SegmentedOption<T>>;
  onChange: (value: T) => void;
  fullWidthOnMobile?: boolean;
  /** 始终占满父容器宽度并均分列宽（适用于容器查询控制的单栏切换或等宽网格） */
  fullWidth?: boolean;
  className?: string;
}

/**
 * 全站统一的分段切换器原语
 */
export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  fullWidthOnMobile = false,
  fullWidth = false,
  className = '',
}: SegmentedControlProps<T>) {
  const isGrid = fullWidth || fullWidthOnMobile;
  const containerLayout = fullWidth
    ? 'w-full grid'
    : fullWidthOnMobile
    ? 'w-full sm:w-auto grid sm:inline-flex'
    : 'inline-flex';

  return (
    <div
      className={`${containerLayout} items-center h-8 p-0.5 rounded-xl bg-slate-100/85 border border-slate-200/70 shrink-0 ${className}`}
      style={
        isGrid
          ? { gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }
          : undefined
      }
    >
      {options.map((opt) => {
        const isActive = opt.value === value;
        const activeClass =
          opt.activeTone === 'good'
            ? 'bg-white text-emerald-700 shadow-xs ring-1 ring-emerald-200/80'
            : opt.activeTone === 'bad'
            ? 'bg-white text-rose-700 shadow-xs ring-1 ring-rose-200/80'
            : 'bg-white text-sky-700 shadow-xs';

        return (
          <button
            key={opt.value}
            type="button"
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={`h-full flex items-center justify-center gap-1 px-2.5 rounded-[10px] text-xs font-bold whitespace-nowrap transition-all cursor-pointer ${
              isActive ? activeClass : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {opt.icon}
            <span>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}
