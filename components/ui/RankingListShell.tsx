import React from 'react';

export type RankingShellTone = 'neutral' | 'good' | 'bad';

export interface RankingListShellProps {
  header?: React.ReactNode;
  footer?: React.ReactNode;
  tone?: RankingShellTone;
  children: React.ReactNode;
  className?: string;
  bodyClassName?: string;
  /** 控制头部显隐与 display 类名，默认 "flex"；单栏 Tab 模式下可传 "hidden @[560px]:flex" 避免重复标题 */
  headerVisibilityClass?: string;
}

/**
 * 全站统一的排行榜列表容器原语（白底分割线列表，杜绝卡片套卡片）
 * - 顶部可选语义色标题条（good / bad / neutral）
 * - 中间为 1px 细分割线列表体
 * - 底部可选居中分页栏
 */
export const RankingListShell: React.FC<RankingListShellProps> = ({
  header,
  footer,
  tone = 'neutral',
  children,
  className = '',
  bodyClassName = '',
  headerVisibilityClass,
}) => {
  const headerToneClass =
    tone === 'good'
      ? 'bg-emerald-50/50 border-emerald-100/80'
      : tone === 'bad'
      ? 'bg-rose-50/50 border-rose-100/80'
      : 'bg-slate-50/70 border-slate-100';

  return (
    <div
      className={`flex flex-col rounded-xl border border-slate-200/80 bg-white overflow-hidden shadow-2xs ${className}`}
    >
      {header && (
        <div
          className={`${headerVisibilityClass || 'flex'} px-3 py-2.5 border-b items-center justify-between gap-2 ${headerToneClass}`}
        >
          {header}
        </div>
      )}

      <div className={`divide-y divide-slate-100 flex-1 ${bodyClassName}`}>{children}</div>

      {footer && (
        <div className="px-3 py-2 border-t border-slate-100 bg-slate-50/30 flex items-center justify-center">
          {footer}
        </div>
      )}
    </div>
  );
};
