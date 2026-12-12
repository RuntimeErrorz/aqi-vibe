'use client';

import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import ReactECharts, { EChartsReactProps } from 'echarts-for-react';

export interface TouchClickDismissCheck {
  wasOpen: boolean;
  moved: boolean;
  isLegendTap: boolean;
  didShowDuringTap: boolean;
  prevActiveKey: string | null;
  nextActiveKey: string | null;
}

/**
 * 统一增强 ECharts tooltip 配置：
 * 1. 默认注入 `confine: true`（可由调用方显式传 `confine: false` 覆盖），防止移动端弹出层溢出图表卡片或遮挡顶栏；
 * 2. 将 ECharts 硬编码的 `z-index: 9999999` 压回 `z-index: 30`（低于顶栏 `z-[9999]` 与下拉抽屉 `z-40`/`z-50`）。
 */
export function enhanceEChartTooltipOption(
  option: Record<string, any>,
  confineTooltip = true
): Record<string, any> {
  if (!option || typeof option !== 'object') return option;
  const rawTooltip = option.tooltip;
  if (!rawTooltip || Array.isArray(rawTooltip) || typeof rawTooltip !== 'object') {
    return option;
  }

  const existingExtra = typeof rawTooltip.extraCssText === 'string' ? rawTooltip.extraCssText : '';
  const hasZIndex = /(?:^|;)\s*z-index\s*:/i.test(existingExtra);
  const nextExtra = hasZIndex
    ? existingExtra
    : `${existingExtra ? `${existingExtra.replace(/;\s*$/, '')}; ` : ''}z-index: 30;`;

  return {
    ...option,
    tooltip: {
      confine: confineTooltip,
      ...rawTooltip,
      extraCssText: nextExtra,
    },
  };
}

/**
 * 判定移动端触摸轻点图表内部时，是否应当收起当前已展开的 tooltip：
 * - 滑动拖拽或点击图例/图例翻页时不误关；
 * - 点击空白区（未触发新数据点）或再次轻点同一数据点时，平滑收起弹出层。
 */
export function shouldDismissOnTouchClick({
  wasOpen,
  moved,
  isLegendTap,
  didShowDuringTap,
  prevActiveKey,
  nextActiveKey,
}: TouchClickDismissCheck): boolean {
  if (!wasOpen || moved || isLegendTap) return false;
  if (!didShowDuringTap) return true;
  if (prevActiveKey !== null && nextActiveKey !== null && prevActiveKey === nextActiveKey) {
    return true;
  }
  return false;
}

export interface ResponsiveEChartProps extends Omit<EChartsReactProps, 'className'> {
  /** 外层容器样式类（默认占满父容器并建立独立层叠上下文） */
  containerClassName?: string;
  /** 透传给 ReactECharts 自身的 className */
  chartClassName?: string;
  /** 是否将 tooltip 限制在图表容器内部，默认 true（热力图等极矮容器可传 false） */
  confineTooltip?: boolean;
  /** 是否建立独立 CSS 层叠上下文（isolation: isolate + z-0），默认 true */
  isolateStacking?: boolean;
}

interface TouchGestureState {
  x: number;
  y: number;
  moved: boolean;
  wasOpen: boolean;
  prevKey: string | null;
  startTime: number;
}

/**
 * 全站统一 ECharts 响应式交互包装器：
 * - 通过 `relative z-0 isolate` + `z-index: 30` 彻底杜绝 ECharts 默认 `z-index: 9999999` 遮挡顶栏与抽屉；
 * - 修复 zrender 在现代触屏浏览器上忽略 touch `pointerout`/`pointermove` 导致 tooltip 粘滞难消失的问题：
 *   支持点击图表外任意位置即刻关闭、Escape 关闭、移动端再点同点/空白处切换关闭（页面滚动时不强行关闭）。
 */
export const ResponsiveEChart = React.forwardRef<ReactECharts, ResponsiveEChartProps>(
  function ResponsiveEChart(
    {
      option,
      containerClassName = 'w-full h-full',
      chartClassName,
      confineTooltip = true,
      isolateStacking = true,
      onChartReady,
      style,
      ...rest
    },
    forwardedRef
  ) {
    const containerRef = useRef<HTMLDivElement>(null);
    const localChartRef = useRef<ReactECharts | null>(null);
    const cleanupChartListenersRef = useRef<(() => void) | null>(null);

    const isTipVisibleRef = useRef(false);
    const activeKeyRef = useRef<string | null>(null);
    const lastShowStampRef = useRef(0);
    const lastLegendTapStampRef = useRef(0);
    const lastPointerTypeRef = useRef<string>('mouse');
    const touchGestureRef = useRef<TouchGestureState | null>(null);

    const setChartRef = useCallback(
      (node: ReactECharts | null) => {
        localChartRef.current = node;
        if (typeof forwardedRef === 'function') {
          forwardedRef(node);
        } else if (forwardedRef) {
          forwardedRef.current = node;
        }
      },
      [forwardedRef]
    );

    const dismissTooltip = useCallback(() => {
      const instance = localChartRef.current?.getEchartsInstance?.();
      if (instance && !instance.isDisposed?.()) {
        try {
          instance.dispatchAction({ type: 'updateAxisPointer', currTrigger: 'leave' });
          instance.dispatchAction({ type: 'hideTip' });
          instance.dispatchAction({ type: 'downplay' });
        } catch {
          // 忽略实例切换或销毁瞬间的安全边界异常
        }
      }
      isTipVisibleRef.current = false;
      activeKeyRef.current = null;
    }, []);

    const enhancedOption = useMemo(
      () => enhanceEChartTooltipOption(option, confineTooltip),
      [option, confineTooltip]
    );

    const handleChartReady = useCallback(
      (instance: any) => {
        cleanupChartListenersRef.current?.();
        cleanupChartListenersRef.current = null;

        if (instance && typeof instance.on === 'function') {
          const handleAxisPointer = (event: any) => {
            if (event?.currTrigger === 'leave') {
              isTipVisibleRef.current = false;
              activeKeyRef.current = null;
              return;
            }
            const axisVal = event?.axesInfo?.[0]?.value;
            if (axisVal !== undefined && axisVal !== null) {
              isTipVisibleRef.current = true;
              activeKeyRef.current = `axis:${axisVal}`;
              lastShowStampRef.current = performance.now();
            }
          };

          const handleShowTip = (event: any) => {
            isTipVisibleRef.current = true;
            lastShowStampRef.current = performance.now();
            if (event?.dataIndex !== undefined && event?.dataIndex !== null) {
              const sIdx = event?.seriesIndex ?? 0;
              // 若已由 updateAxisPointer 记录精准轴索引，不覆盖轴索引键，避免与同类事件不一致
              if (!activeKeyRef.current?.startsWith('axis:')) {
                activeKeyRef.current = `item:${sIdx}:${event.dataIndex}`;
              }
            }
          };

          const handleHideTip = () => {
            isTipVisibleRef.current = false;
            activeKeyRef.current = null;
          };

          const handleChartClick = (params: any) => {
            if (params?.componentType === 'series') {
              const sIdx = params.seriesIndex ?? 0;
              const dIdx = params.dataIndex ?? params.name;
              if (dIdx !== undefined && dIdx !== null && !activeKeyRef.current?.startsWith('axis:')) {
                activeKeyRef.current = `item:${sIdx}:${dIdx}`;
                isTipVisibleRef.current = true;
                lastShowStampRef.current = performance.now();
              }
            }
          };

          const handleLegendInteraction = () => {
            lastLegendTapStampRef.current = performance.now();
          };

          const handleGlobalOut = () => {
            isTipVisibleRef.current = false;
            activeKeyRef.current = null;
          };

          instance.on('updateAxisPointer', handleAxisPointer);
          instance.on('showTip', handleShowTip);
          instance.on('hideTip', handleHideTip);
          instance.on('click', handleChartClick);
          instance.on('legendselectchanged', handleLegendInteraction);
          instance.on('legendscroll', handleLegendInteraction);

          const zr = typeof instance.getZr === 'function' ? instance.getZr() : null;
          zr?.on?.('globalout', handleGlobalOut);

          cleanupChartListenersRef.current = () => {
            if (!instance.isDisposed?.()) {
              instance.off('updateAxisPointer', handleAxisPointer);
              instance.off('showTip', handleShowTip);
              instance.off('hideTip', handleHideTip);
              instance.off('click', handleChartClick);
              instance.off('legendselectchanged', handleLegendInteraction);
              instance.off('legendscroll', handleLegendInteraction);
              zr?.off?.('globalout', handleGlobalOut);
            }
          };
        }

        onChartReady?.(instance);
      },
      [onChartReady]
    );

    // 全局外部点击与 Escape 监听：确保移动端轻点图表外任意区域时弹出层立即干净收起（滚动时不强行关闭）
    useEffect(() => {
      if (typeof window === 'undefined' || typeof document === 'undefined') return;

      const handleOutsidePointerDown = (event: Event) => {
        if (!isTipVisibleRef.current) return;
        const container = containerRef.current;
        const target = event.target as Node | null;
        if (container && target && container.contains(target)) return;
        dismissTooltip();
      };

      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape' && isTipVisibleRef.current) {
          dismissTooltip();
        }
      };

      const usePointer = 'PointerEvent' in window;
      if (usePointer) {
        document.addEventListener('pointerdown', handleOutsidePointerDown, {
          capture: true,
          passive: true,
        });
      } else {
        document.addEventListener('touchstart', handleOutsidePointerDown, {
          capture: true,
          passive: true,
        });
        document.addEventListener('mousedown', handleOutsidePointerDown, {
          capture: true,
          passive: true,
        });
      }

      window.addEventListener('keydown', handleKeyDown);

      return () => {
        if (usePointer) {
          document.removeEventListener('pointerdown', handleOutsidePointerDown, true);
        } else {
          document.removeEventListener('touchstart', handleOutsidePointerDown, true);
          document.removeEventListener('mousedown', handleOutsidePointerDown, true);
        }
        window.removeEventListener('keydown', handleKeyDown);
        cleanupChartListenersRef.current?.();
        cleanupChartListenersRef.current = null;
      };
    }, [dismissTooltip]);

    const handlePointerDownCapture = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
      lastPointerTypeRef.current = e.pointerType || 'mouse';
      if (e.pointerType === 'touch' || e.pointerType === 'pen') {
        touchGestureRef.current = {
          x: e.clientX,
          y: e.clientY,
          moved: false,
          wasOpen: isTipVisibleRef.current,
          prevKey: activeKeyRef.current,
          startTime: performance.now(),
        };
      } else {
        touchGestureRef.current = null;
      }
    }, []);

    const handlePointerMoveCapture = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
      const gesture = touchGestureRef.current;
      if (!gesture || gesture.moved) return;
      if (Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y) > 8) {
        gesture.moved = true;
      }
    }, []);

    const handleClickBubble = useCallback(() => {
      const pointerType = lastPointerTypeRef.current;
      if (pointerType !== 'touch' && pointerType !== 'pen') return;

      const gesture = touchGestureRef.current;
      touchGestureRef.current = null;
      if (!gesture) return;

      const now = performance.now();
      const isLegendTap = now - lastLegendTapStampRef.current < 150;
      const didShowDuringTap = lastShowStampRef.current >= gesture.startTime;

      if (
        shouldDismissOnTouchClick({
          wasOpen: gesture.wasOpen,
          moved: gesture.moved,
          isLegendTap,
          didShowDuringTap,
          prevActiveKey: gesture.prevKey,
          nextActiveKey: activeKeyRef.current,
        })
      ) {
        dismissTooltip();
      }
    }, [dismissTooltip]);

    const wrapperClasses = isolateStacking
      ? `relative z-0 isolate ${containerClassName}`
      : `relative ${containerClassName}`;

    return (
      <div
        ref={containerRef}
        className={wrapperClasses}
        onPointerDownCapture={handlePointerDownCapture}
        onPointerMoveCapture={handlePointerMoveCapture}
        onClick={handleClickBubble}
      >
        <ReactECharts
          ref={setChartRef}
          option={enhancedOption}
          className={chartClassName}
          style={{ height: '100%', width: '100%', ...style }}
          onChartReady={handleChartReady}
          {...rest}
        />
      </div>
    );
  }
);
