'use client';

import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { Heart, X } from 'lucide-react';
import { findCity } from '@/lib/constants/cities';
import { AirQualityRecord, AQIEvaluation, CityMeta } from '@/lib/types';
import { reorderWatchlistIds } from './StandardContext';

export interface SlotRect {
  left: number;
  top: number;
  width: number;
  height: number;
  relLeft: number;
  relTop: number;
}

const LONG_PRESS_MS = 230;
const MOVE_CANCEL_THRESHOLD_PX = 8;
const SETTLE_DURATION_MS = 200;
const SPRING_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

/**
 * 纯函数：计算在将 originIndex 拖动至 targetIndex 时，原位置为 itemIndex 的卡片应当移动到的视觉槽位索引
 */
export function computeDisplacedSlotIndex(
  itemIndex: number,
  originIndex: number,
  targetIndex: number
): number {
  if (itemIndex === originIndex) return targetIndex;
  if (originIndex < targetIndex) {
    if (itemIndex > originIndex && itemIndex <= targetIndex) {
      return itemIndex - 1;
    }
  } else if (originIndex > targetIndex) {
    if (itemIndex >= targetIndex && itemIndex < originIndex) {
      return itemIndex + 1;
    }
  }
  return itemIndex;
}

/**
 * 纯函数：根据被拖动卡片的几何中心点命中目标槽位（内置槽位间隙死区防抖 + 网格边缘吸附）
 */
export function resolveTargetSlotIndex(
  centerX: number,
  centerY: number,
  slots: SlotRect[],
  currentTargetIndex: number
): number {
  if (slots.length <= 1) return 0;

  // 1. 优先命中中心点直接落入的槽位（网格 gap 天然充当防抖滞后带）
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    if (
      centerX >= s.left &&
      centerX <= s.left + s.width &&
      centerY >= s.top &&
      centerY <= s.top + s.height
    ) {
      return i;
    }
  }

  // 2. 位于网格包络盒内部但在卡片缝隙中时保持当前目标槽位，防止边缘闪烁
  let minLeft = Infinity;
  let minTop = Infinity;
  let maxRight = -Infinity;
  let maxBottom = -Infinity;
  for (const s of slots) {
    if (s.left < minLeft) minLeft = s.left;
    if (s.top < minTop) minTop = s.top;
    if (s.left + s.width > maxRight) maxRight = s.left + s.width;
    if (s.top + s.height > maxBottom) maxBottom = s.top + s.height;
  }

  const insideBounds =
    centerX >= minLeft &&
    centerX <= maxRight &&
    centerY >= minTop &&
    centerY <= maxBottom;

  if (insideBounds) {
    // 奇数个城市时，最后一行右侧空位归入末尾槽位
    const lastSlot = slots[slots.length - 1];
    if (
      slots.length % 2 === 1 &&
      centerY >= lastSlot.top &&
      centerX > lastSlot.left + lastSlot.width
    ) {
      return slots.length - 1;
    }
    return currentTargetIndex;
  }

  // 3. 拖出网格边界时，吸附到欧氏距离最近的槽位
  let nearestIdx = currentTargetIndex;
  let bestDistSq = Infinity;
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    const cx = s.left + s.width / 2;
    const cy = s.top + s.height / 2;
    const dSq = (centerX - cx) ** 2 + (centerY - cy) ** 2;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      nearestIdx = i;
    }
  }
  return nearestIdx;
}

interface DragSession {
  dragId: string;
  originIndex: number;
  targetIndex: number;
  slots: SlotRect[];
  phase: 'dragging' | 'settling';
  settleX: number;
  settleY: number;
}

interface PendingPress {
  id: string;
  index: number;
  pointerId: number;
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  timerId: number;
}

export interface WatchlistSortableGridProps {
  watchlistIds: string[];
  activeCityId: string;
  favoriteCityId: string;
  cityCompositeRecords: Record<string, AirQualityRecord>;
  failedAtMap: Record<string, number>;
  failedRetryTtlMs: number;
  getCityEval: (cityId: string) => AQIEvaluation | null;
  onSelectCity: (city: CityMeta) => void;
  onSetFavorite: (cityId: string) => void;
  onRemoveCity: (cityId: string) => void;
  onReorder: (nextIds: string[]) => void;
  onDraggingChange?: (dragging: boolean) => void;
}

export const WatchlistSortableGrid: React.FC<WatchlistSortableGridProps> = ({
  watchlistIds,
  activeCityId,
  favoriteCityId,
  cityCompositeRecords,
  failedAtMap,
  failedRetryTtlMs,
  getCityEval,
  onSelectCity,
  onSetFavorite,
  onRemoveCity,
  onReorder,
  onDraggingChange,
}) => {
  const visibleCities = useMemo(
    () =>
      watchlistIds
        .map((cid) => findCity(cid))
        .filter((city): city is CityMeta => Boolean(city)),
    [watchlistIds]
  );

  const visibleIds = useMemo(() => visibleCities.map((c) => c.id), [visibleCities]);
  const visibleIdsRef = useRef<string[]>(visibleIds);
  visibleIdsRef.current = visibleIds;

  const gridRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const [pressingId, setPressingId] = useState<string | null>(null);
  const [dragSession, setDragSession] = useState<DragSession | null>(null);

  const dragSessionRef = useRef<DragSession | null>(null);
  dragSessionRef.current = dragSession;

  const pendingPressRef = useRef<PendingPress | null>(null);
  const dragPointerIdRef = useRef<number | null>(null);
  const dragOriginPointerRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const latestDeltaRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const suppressClickUntilRef = useRef<number>(0);
  const settleTimerRef = useRef<number | null>(null);

  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;
  const onDraggingChangeRef = useRef(onDraggingChange);
  onDraggingChangeRef.current = onDraggingChange;

  const isDraggingActive = dragSession !== null;

  useEffect(() => {
    onDraggingChangeRef.current?.(isDraggingActive);
  }, [isDraggingActive]);

  const clearPendingPress = useCallback(() => {
    if (pendingPressRef.current) {
      window.clearTimeout(pendingPressRef.current.timerId);
      pendingPressRef.current = null;
    }
    setPressingId(null);
  }, []);

  const finishDrag = useCallback((cancel: boolean) => {
    const session = dragSessionRef.current;
    if (!session || session.phase === 'settling') return;

    dragPointerIdRef.current = null;
    suppressClickUntilRef.current = Date.now() + 360;

    const finalTargetIndex = cancel ? session.originIndex : session.targetIndex;
    const originSlot = session.slots[session.originIndex];
    const targetSlot = session.slots[finalTargetIndex];
    const settleX = targetSlot && originSlot ? targetSlot.left - originSlot.left : 0;
    const settleY = targetSlot && originSlot ? targetSlot.top - originSlot.top : 0;

    const settlingSession: DragSession = {
      ...session,
      targetIndex: finalTargetIndex,
      phase: 'settling',
      settleX,
      settleY,
    };
    dragSessionRef.current = settlingSession;
    setDragSession(settlingSession);

    // 显式驱动被拖动卡片平滑落位（防止仅在同一槽位内微移后 React VDOM diff 跳过 transform 更新）
    const draggedEl = itemRefs.current[session.dragId];
    if (draggedEl) {
      draggedEl.style.transition = `transform ${SETTLE_DURATION_MS}ms ${SPRING_EASE}`;
      draggedEl.style.transform = `translate3d(${settleX}px, ${settleY}px, 0)`;
    }

    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
    }

    const idsSnapshot = visibleIdsRef.current;
    const shouldCommit = !cancel && finalTargetIndex !== session.originIndex;

    settleTimerRef.current = window.setTimeout(() => {
      settleTimerRef.current = null;
      latestDeltaRef.current = { dx: 0, dy: 0 };
      dragSessionRef.current = null;
      const el = itemRefs.current[session.dragId];
      if (el) {
        el.style.transition = '';
        el.style.transform = '';
      }
      if (shouldCommit) {
        onReorderRef.current(
          reorderWatchlistIds(idsSnapshot, session.originIndex, finalTargetIndex)
        );
      }
      setDragSession(null);
    }, SETTLE_DURATION_MS + 10);
  }, []);

  // 全局指针事件：处理长按取消、1:1 跟手位移、自然避让判定、松手落位与 Escape 取消
  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      // 阶段 1：尚未激活拖动，若手指/鼠标移动超阈值则取消长按以允许正常滚动
      const pending = pendingPressRef.current;
      if (pending && e.pointerId === pending.pointerId) {
        pending.currentX = e.clientX;
        pending.currentY = e.clientY;
        const dist = Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY);
        if (dist > MOVE_CANCEL_THRESHOLD_PX) {
          clearPendingPress();
        }
        return;
      }

      // 阶段 2：已进入拖动状态，直接更新 GPU transform（零 React 重绘延迟）
      const session = dragSessionRef.current;
      if (!session || session.phase !== 'dragging') return;
      if (dragPointerIdRef.current !== null && e.pointerId !== dragPointerIdRef.current) return;

      const dx = e.clientX - dragOriginPointerRef.current.x;
      const dy = e.clientY - dragOriginPointerRef.current.y;
      latestDeltaRef.current = { dx, dy };

      const draggedEl = itemRefs.current[session.dragId];
      if (draggedEl) {
        draggedEl.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      }

      const originSlot = session.slots[session.originIndex];
      if (!originSlot) return;

      const centerX = originSlot.left + originSlot.width / 2 + dx;
      const centerY = originSlot.top + originSlot.height / 2 + dy;
      const nextTarget = resolveTargetSlotIndex(
        centerX,
        centerY,
        session.slots,
        session.targetIndex
      );

      if (nextTarget !== session.targetIndex) {
        const updated: DragSession = { ...session, targetIndex: nextTarget };
        dragSessionRef.current = updated;
        setDragSession(updated);
      }
    };

    const handlePointerUp = (e: PointerEvent) => {
      const pending = pendingPressRef.current;
      if (pending && e.pointerId === pending.pointerId) {
        clearPendingPress();
      }
      const session = dragSessionRef.current;
      if (
        session &&
        session.phase === 'dragging' &&
        (dragPointerIdRef.current === null || e.pointerId === dragPointerIdRef.current)
      ) {
        finishDrag(false);
      }
    };

    const handlePointerCancel = (e: PointerEvent) => {
      const pending = pendingPressRef.current;
      if (pending && e.pointerId === pending.pointerId) {
        clearPendingPress();
      }
      const session = dragSessionRef.current;
      if (
        session &&
        session.phase === 'dragging' &&
        (dragPointerIdRef.current === null || e.pointerId === dragPointerIdRef.current)
      ) {
        finishDrag(true);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && dragSessionRef.current?.phase === 'dragging') {
        e.preventDefault();
        e.stopPropagation();
        finishDrag(true);
      }
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('keydown', handleKeyDown, true);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [clearPendingPress, finishDrag]);

  // 拖动期间阻止移动端页面/容器滚动并禁用文本选区
  useEffect(() => {
    if (!dragSession || dragSession.phase !== 'dragging') return;
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'grabbing';

    const preventTouchScroll = (e: TouchEvent) => {
      e.preventDefault();
    };
    window.addEventListener('touchmove', preventTouchScroll, { passive: false });

    return () => {
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      window.removeEventListener('touchmove', preventTouchScroll);
    };
  }, [dragSession?.phase]);

  // 组件卸载清理
  useEffect(() => {
    return () => {
      if (pendingPressRef.current) {
        window.clearTimeout(pendingPressRef.current.timerId);
        pendingPressRef.current = null;
      }
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
      onDraggingChangeRef.current?.(false);
    };
  }, []);

  const activateDrag = useCallback((pending: PendingPress) => {
    const gridEl = gridRef.current;
    const ids = visibleIdsRef.current;
    if (!gridEl || ids.length <= 1) return;

    const gridRect = gridEl.getBoundingClientRect();
    const slots: SlotRect[] = [];
    for (const id of ids) {
      const el = itemRefs.current[id];
      if (!el) return;
      const r = el.getBoundingClientRect();
      slots.push({
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        relLeft: r.left - gridRect.left,
        relTop: r.top - gridRect.top,
      });
    }

    const originIndex = ids.indexOf(pending.id);
    if (originIndex < 0) return;

    pendingPressRef.current = null;
    setPressingId(null);

    dragPointerIdRef.current = pending.pointerId;
    dragOriginPointerRef.current = { x: pending.currentX, y: pending.currentY };
    latestDeltaRef.current = { dx: 0, dy: 0 };
    suppressClickUntilRef.current = Date.now() + 360;

    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(12);
      } catch {}
    }

    const nextSession: DragSession = {
      dragId: pending.id,
      originIndex,
      targetIndex: originIndex,
      slots,
      phase: 'dragging',
      settleX: 0,
      settleY: 0,
    };
    dragSessionRef.current = nextSession;
    setDragSession(nextSession);
  }, []);

  const handleCardPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    cityId: string,
    index: number
  ) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (visibleCities.length <= 1) return;
    if (dragSessionRef.current) return;

    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest('button,[data-no-drag]')) return;

    clearPendingPress();
    setPressingId(cityId);

    const pending: PendingPress = {
      id: cityId,
      index,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      currentX: e.clientX,
      currentY: e.clientY,
      timerId: 0,
    };

    pending.timerId = window.setTimeout(() => {
      if (pendingPressRef.current === pending) {
        activateDrag(pending);
      }
    }, LONG_PRESS_MS);

    pendingPressRef.current = pending;
  };

  const handleCardClick = (city: CityMeta) => {
    if (dragSessionRef.current || Date.now() < suppressClickUntilRef.current) {
      return;
    }
    onSelectCity(city);
  };

  const ghostSlot =
    dragSession && dragSession.slots[dragSession.targetIndex]
      ? dragSession.slots[dragSession.targetIndex]
      : null;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-[11px] gap-2">
        <span className="font-bold text-slate-500">
          我的关注城市 ({visibleCities.length})
        </span>
        <span
          className={`text-[10px] transition-colors ${
            dragSession?.phase === 'dragging'
              ? 'text-sky-600 font-semibold'
              : 'text-slate-400'
          }`}
        >
          {dragSession?.phase === 'dragging'
            ? '拖动调整顺序，松手自动保存'
            : visibleCities.length > 1
            ? '长按拖动排序 · 红心设最爱'
            : '全城实测均值 · 红心为默认主城'}
        </span>
      </div>

      <div ref={gridRef} className="relative grid grid-cols-2 gap-1.5">
        {/* 目标落位虚线占位幽灵框（随目标槽位平滑滑移） */}
        {ghostSlot && (
          <div
            aria-hidden="true"
            className="absolute left-0 top-0 rounded-xl border border-dashed border-sky-300/90 bg-sky-50/60 pointer-events-none z-0"
            style={{
              width: ghostSlot.width,
              height: ghostSlot.height,
              transform: `translate3d(${ghostSlot.relLeft}px, ${ghostSlot.relTop}px, 0)`,
              transition: `transform 220ms ${SPRING_EASE}, opacity 160ms ease`,
              opacity: dragSession?.phase === 'settling' ? 0.35 : 1,
            }}
          />
        )}

        {visibleCities.map((city, idx) => {
          const cid = city.id;
          const ev = getCityEval(cid);
          const rec = cityCompositeRecords[cid];
          const isFailed = Boolean(
            failedAtMap[cid] && Date.now() - failedAtMap[cid] < failedRetryTtlMs
          );
          const isActive = activeCityId === cid;
          const isFav = favoriteCityId === cid;
          const isPressing = pressingId === cid && !dragSession;
          const isDragged = dragSession?.dragId === cid;
          const isDraggingCard = isDragged && dragSession?.phase === 'dragging';
          const isSettlingCard = isDragged && dragSession?.phase === 'settling';

          // 计算外层位移（100% GPU translate3d，不触发任何重排）
          const outerStyle: React.CSSProperties = {
            WebkitTouchCallout: 'none',
          };

          if (dragSession) {
            if (isDraggingCard) {
              outerStyle.transform = `translate3d(${latestDeltaRef.current.dx}px, ${latestDeltaRef.current.dy}px, 0)`;
              outerStyle.zIndex = 30;
              outerStyle.willChange = 'transform';
            } else if (isSettlingCard) {
              outerStyle.transform = `translate3d(${dragSession.settleX}px, ${dragSession.settleY}px, 0)`;
              outerStyle.transition = `transform ${SETTLE_DURATION_MS}ms ${SPRING_EASE}`;
              outerStyle.zIndex = 30;
              outerStyle.willChange = 'transform';
            } else {
              const targetSlotIdx = computeDisplacedSlotIndex(
                idx,
                dragSession.originIndex,
                dragSession.targetIndex
              );
              const fromSlot = dragSession.slots[idx];
              const toSlot = dragSession.slots[targetSlotIdx];
              const shiftX = fromSlot && toSlot ? toSlot.left - fromSlot.left : 0;
              const shiftY = fromSlot && toSlot ? toSlot.top - fromSlot.top : 0;
              outerStyle.transform = `translate3d(${shiftX}px, ${shiftY}px, 0)`;
              outerStyle.transition = `transform 260ms ${SPRING_EASE}`;
              outerStyle.zIndex = 10;
              outerStyle.willChange = 'transform';
            }
          }

          // 内层卡片负责弹性抬起缩放与阴影过渡（与外层 1:1 位移完全解耦）
          const innerStyle: React.CSSProperties = {
            transform: isDraggingCard
              ? 'scale(1.045)'
              : isPressing
              ? 'scale(0.975)'
              : 'scale(1)',
            transition: `transform 190ms ${SPRING_EASE}, box-shadow 190ms ease, border-color 160ms ease, background-color 160ms ease`,
          };

          return (
            <div
              key={cid}
              ref={(el) => {
                itemRefs.current[cid] = el;
              }}
              style={outerStyle}
              onPointerDown={(e) => handleCardPointerDown(e, cid, idx)}
              onContextMenu={(e) => {
                if (pressingId === cid || dragSession) {
                  e.preventDefault();
                }
              }}
              onClick={() => handleCardClick(city)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleCardClick(city);
                }
              }}
              title={
                rec
                  ? `${city.nameZh} · ${rec.sourceAttribution?.[0]?.name || '全城实测均值'}${
                      rec.pollutants.pm25 !== undefined ? ` · PM2.5 ${rec.pollutants.pm25} μg/m³` : ''
                    }`
                  : city.nameZh
              }
              className={`relative select-none outline-none focus-visible:ring-2 focus-visible:ring-sky-400 rounded-xl ${
                dragSession && !isDragged ? 'pointer-events-none' : ''
              }`}
            >
              <div
                style={innerStyle}
                className={`group flex items-center justify-between px-2.5 py-2 rounded-xl border text-xs ${
                  isDraggingCard
                    ? 'bg-white border-sky-400 ring-2 ring-sky-400/35 shadow-lg shadow-sky-900/15 text-sky-950 font-bold cursor-grabbing'
                    : isSettlingCard
                    ? 'bg-white border-sky-300 shadow-sm text-sky-950 font-bold cursor-grabbing'
                    : isPressing
                    ? 'bg-sky-50/70 border-sky-300 text-sky-900 font-semibold cursor-grab'
                    : isActive
                    ? 'bg-sky-50/90 border-sky-300 text-sky-900 font-bold shadow-2xs cursor-pointer'
                    : 'bg-white border-slate-200/80 hover:border-slate-300 hover:bg-slate-50 text-slate-700 font-medium cursor-pointer'
                }`}
              >
                <div className="flex items-center space-x-1.5 min-w-0 pr-1">
                  <button
                    type="button"
                    data-no-drag
                    onClick={(e) => {
                      e.stopPropagation();
                      if (dragSessionRef.current) return;
                      onSetFavorite(cid);
                    }}
                    title={isFav ? '当前最爱城市' : `将 ${city.nameZh} 设为最爱城市`}
                    aria-label={`将 ${city.nameZh} 设为最爱城市`}
                    className="p-0.5 rounded hover:bg-rose-50 cursor-pointer shrink-0"
                  >
                    <Heart
                      className={`w-3 h-3 transition-colors ${
                        isFav
                          ? 'fill-rose-500 text-rose-500'
                          : 'text-slate-300 group-hover:text-rose-400'
                      }`}
                    />
                  </button>
                  <span className="truncate">{city.nameZh}</span>
                </div>

                <div className="flex items-center space-x-1 shrink-0">
                  {ev && ev.aqi > 0 ? (
                    <span
                      className="px-1.5 py-0.5 rounded text-[10px] font-mono font-bold tabular-nums text-white leading-none"
                      style={{ backgroundColor: ev.color }}
                    >
                      {ev.aqi}
                    </span>
                  ) : ev?.isOffline || ev?.aqi === 0 || isFailed ? (
                    <span className="px-1 py-0.5 rounded text-[10px] bg-slate-100 text-slate-400 leading-none">
                      --
                    </span>
                  ) : (
                    <span className="w-6 h-3.5 rounded bg-slate-100 animate-pulse inline-block" />
                  )}

                  {visibleCities.length > 1 && (
                    <button
                      type="button"
                      data-no-drag
                      onClick={(e) => {
                        e.stopPropagation();
                        if (dragSessionRef.current) return;
                        onRemoveCity(cid);
                      }}
                      aria-label={`移出关注 ${city.nameZh}`}
                      className="p-0.5 rounded text-slate-300 hover:text-slate-600 hover:bg-slate-200/70 opacity-60 group-hover:opacity-100 transition-opacity cursor-pointer"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
