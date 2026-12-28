'use client';

import React from 'react';

export type RankTone = 'neutral' | 'good' | 'bad';

export interface RankNumberProps {
  rank: number;
  tone?: RankTone;
  className?: string;
}

/**
 * 全站统一的纯数字排名原语（无外框圆章，居中对齐等宽数字）
 * - 前 3 名通过字重与轻量语义色区分层级
 * - 第 4 名起使用弱化中性灰，保持长列表扫读清爽
 */
export const RankNumber: React.FC<RankNumberProps> = ({
  rank,
  tone = 'neutral',
  className = '',
}) => {
  const isTop3 = rank > 0 && rank <= 3;

  const toneClass = isTop3
    ? tone === 'good'
      ? 'font-extrabold text-emerald-600'
      : tone === 'bad'
      ? 'font-extrabold text-rose-600'
      : 'font-extrabold text-slate-700'
    : 'font-bold text-slate-400';

  return (
    <span
      className={`min-w-[20px] text-center text-xs leading-none tabular-nums shrink-0 select-none ${toneClass} ${className}`}
    >
      {rank}
    </span>
  );
};
