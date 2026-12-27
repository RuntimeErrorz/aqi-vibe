# AQI Vibe 设计系统规范 (`DESIGN.md`)

> 本规范是 AQI Vibe 前端界面与交互的**单一视觉事实源**。所有新增页面、模块重构及智能体迭代必须优先复用 `components/ui/` 原语并遵循以下约束，严禁在不同模块中重复手写风格迥异的同类组件。

---

## 1. 设计原则 (Design Principles)

1. **数据优先，克制留白**：环境监测是严肃科学数据产品，界面保持清爽浅色底与高对比度数字，避免“卡片套卡片”、花哨渐变大框和装饰性徽章。
2. **单一语义色源**：所有 AQI 等级颜色 100% 来源于 `lib/aqi-calculator.ts` 的 `getCNEvaluation` / `getUSEvaluation`，严禁在业务组件中手写 6 档 Tailwind 颜色分支。
3. **平实客观文案**：杜绝夸张修饰词（如“最清新”“最严峻”“沙盘”“档案”“演进轨迹”等），直接陈述客观事实（如“空气质量最好”“空气质量最差”“较基准年变化”）。
4. **零重复信息**：页头、标签页或行内已展示的总数与排名范围，不在列表底部或子标题重复堆叠。

---

## 2. 设计变量 (Design Tokens)

集中定义于 `app/globals.css` `:root`：

| 类别 | Token | 值 | 用途 |
| :--- | :--- | :--- | :--- |
| **画布与表面** | `--background` | `#f8fafc` (`slate-50`) | 页面底色 |
| | `--surface-card` | `#ffffff` | 主面板与列表底色（`.glass-panel`） |
| | `--surface-subtle` | `#f8fafc` | 筛选条、浅灰表头、悬停底色 |
| | `--surface-muted` | `#f1f5f9` (`slate-100`) | 分段切换器轨道、轻量标签底色 |
| **边框** | `--border-default` | `#e2e8f0` (`slate-200`) | 卡片与控件主边框 |
| | `--border-subtle` | `#f1f5f9` (`slate-100`) | 列表行间 `divide-y` 分割线 |
| **文字层级** | `--text-primary` | `#0f172a` (`slate-900`) | 标题、城市名、核心指标数值 |
| | `--text-secondary` | `#475569` (`slate-600`) | 次级标签、正文说明 |
| | `--text-muted` | `#94a3b8` (`slate-400`) | 排名序号、指标键名、辅助信息 |
| **语义强调** | `--accent-brand` | `#0284c7` (`sky-600`) | 主操作、选中态、链接悬停 |
| | `--accent-good` | `#059669` (`emerald-600`) | 空气质量最好、改善下降 |
| | `--accent-bad` | `#e11d48` (`rose-600`) | 空气质量最差、恶化上升 |
| **圆角阶梯** | `--radius-panel` | `16px` (`rounded-2xl`) | 页面级大面板（`.glass-panel`） |
| | `--radius-card` | `12px` (`rounded-xl`) | 列表容器、下拉框、分段切换器外框 |
| | `--radius-control` | `8px` (`rounded-lg`) | 分段按钮、小操作按钮 |
| | `--radius-badge` | `6px` (`rounded-md`) | AQI 等级标、轻量胶囊标签 |

---

## 3. 排版与数字规范 (Typography & Numerics)

- **等宽数字强制要求**：所有排名、AQI、污染物浓度、百分比、年份、页码必须加 `tabular-nums`，确保纵向对齐与刷新零抖动。
- **字号阶梯**：
  - 模块主标题：`text-base sm:text-lg font-bold text-slate-900`
  - 子模块标题：`text-sm font-bold text-slate-900`
  - 列表主标题（城市/日期）：`text-sm font-bold text-slate-900`
  - AQI 列表主数值：`text-[15px] font-black leading-none tabular-nums`（桌面表格 `text-base sm:text-lg`）
  - 列表指标明细：`text-xs`（窄屏密集四列可用 `text-[11px] sm:text-xs`）

---

## 4. 核心 UI 原语 (`components/ui/`)

所有排行榜、筛选控制区和指标展示优先从 `components/ui` 导入：

| 组件 | 职责 | 关键规范 |
| :--- | :--- | :--- |
| **`RankingListShell`** | 统一排行榜列表容器 | 白底 `rounded-xl border border-slate-200/80`，内部 `divide-y divide-slate-100`；双栏对比仅在 `header` 用极浅 `good` / `bad` 语义底色区分，**严禁卡片套卡片**；`footer` 自动居中。 |
| **`RankNumber`** | 统一排名数字 | **纯数字、无圆章/奖牌**，`min-w-[20px] text-right tabular-nums`；前 3 名通过 `font-extrabold` + 轻量语义色区分，第 4 名起使用 `text-slate-400 font-bold`。 |
| **`AqiBadge`** | 统一 AQI 数值 + 等级标 | 数值统一 `text-slate-900`（排序高亮态 `text-sky-700`），等级标统一采用官方标准色（15% 底色 + 35% 边框），不额外拼冗余 `AQI` 后缀。 |
| **`SegmentedControl`** | 统一分段切换器 | 统一灰底圆角轨道 + 激活白卡阴影，支持 `brand` / `good` / `bad` 语义激活态及移动端等宽。 |
| **`PageSizeSelect`** | 统一每页条数选择 | 固定放在**模块顶部标题栏右侧**（移动端紧贴标题右侧，桌面端紧贴主切换器右侧），严禁放在列表底部。 |
| **`PaginationJumper`** | 统一分页器 | 位于 `components/PaginationJumper.tsx`，放在列表底部并**水平居中**，两侧不重复堆叠 `第 X~Y / 共 Z` 计数。 |

---

## 5. 排行榜双行布局模板 (Ranking Row Anatomy)

移动端卡片与双栏窄列表统一采用以下双行结构（行内边距统一 `px-3 py-2.5`）：

```text
┌──────────────────────────────────────────────────────────┐
│ [RankNumber] 主标题 副信息           [AqiBadge] [可选操作] │  <- 第 1 行：flex items-baseline gap-2
│              指标 1   指标 2   指标 3   指标 4            │  <- 第 2 行：pl-7 与主标题左对齐，flex-wrap 防溢出
└──────────────────────────────────────────────────────────┘
```

- **水平防溢出**：第 2 行多指标必须支持 `flex-wrap`，主标题与长文本必须配合 `min-w-0 truncate`，杜绝窄屏（360px）右侧裁切。
- **空状态与骨架屏**：直接包裹在 `RankingListShell` 内部，保持外框圆角与高度节奏一致。
