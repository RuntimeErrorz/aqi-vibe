# AQI Vibe (全球与国内空气质量监测及历史统计平台)

AQI Vibe 是一个基于现代化 Web 与 Serverless Edge 架构构建的空气质量监测与长周期历史分析平台。它兼备**国内微观高精度（375+ 城市、2,026+ 国控站点）**与**全球宏观广覆盖（100+ 国家、海外核心名城与任意经纬度）**。

平台完全支持部署在 **Cloudflare Pages / Workers** 或 **GitHub Pages** 上，享受 0 维护成本与全球极速 CDN 响应。

---

## 🌟 核心功能特性

1. **实时大盘总览 (`/`)**
   - 城市模糊中英文搜索与 GPS 经纬度自动定位。
   - 核心 AQI 动态表盘、首要污染物、分级健康出行建议。
   - 气象参数矩阵（温度、湿度、风速、气压）。
   - 六大主要污染物（PM2.5、PM10、O₃、NO₂、SO₂、CO）实测浓度与 IAQI 分项进度条。
   - 过去 24 小时逐小时走势面积折线图与未来 5 天平滑预测走势。
   - 本地国控微观站点点位与清洁对照点即时状态。

2. **全景地图大屏 (`/map`)**
   - 基于 Leaflet 与 CartoDB 深色底图。
   - 引入 **WAQI 实时污染热力瓦片图层**（动态全球平滑渐变，无需自建切片服务器）。
   - 全国 2,026 国控监测站点与全球名城打点交互，点击即刻查看微站编码与坐标。

3. **历史时间机器 (`/history`)**
   - **365 天日历热力图（ECharts Calendar Heatmap）**：以色块直观展示全年 365 天优良中差等级。
   - **近 10 年“蓝天保卫战”成果轨迹（2014-2025）**：双轴折线与柱状图展示 PM2.5 持续大幅削减与优良天数比例提升。
   - 支持一键导出所选年份的空气质量 CSV 报表。

4. **全球沙盘对比 (`/compare`)**
   - 支持自由勾选 2~5 个国内外城市（如北京 vs 伦敦 vs 东京 vs 新德里）。
   - 同一坐标系下对比近 10 年改善曲线与主要污染物构成雷达图。

5. **双评价标准一键切换**
   - **中国国标 (HJ 633-2012)** 与 **美国标准 (US EPA NowCast)** 自由切换，分级断点动态重算。

---

## 🛠️ 技术栈与架构

- **前端 SPA 架构**：Vite 8 + React 19 + React Router 8 + TypeScript 5.9
- **样式引擎**：Tailwind CSS v4 (`@tailwindcss/vite`)
- **可视化图表**：Apache ECharts 5.6（原生 `echarts.init()` + `ResizeObserver` 封装于 `components/ResponsiveEChart.tsx`）
- **全景地图**：Leaflet + WAQI Map Tile Server + Carto 边缘代理底图
- **云端边缘运行时**：Cloudflare Workers (`worker.ts` + Assets + KV + R2 + Cron，经 `@cloudflare/vite-plugin` 与 Wrangler 4 统一开发和部署)
- **测试框架**：Vitest 5 + Python `unittest`
- **数据源通道**：
  - **WAQI REST API**：全球 11,000+ 站点实时查询与地图切片（经 Worker 代理读取服务端 Secrets，零前端密钥）；
  - **QuotSoft 镜像库 + Cloudflare R2**：全国 375+ 城市 2014 年至今逐日科学口径历史归档；
  - **Open-Meteo / 和风天气 / OpenAQ**：多源小时曲线与未来 5 天气象扩散预报。

---

## 🚀 快速启动与本地运行

### 1. 安装依赖
```bash
npm install
```

### 2. 启动本地开发服务（同进程运行前端 HMR + Cloudflare Worker）
```bash
npm run dev
```
打开浏览器访问 [http://localhost:5173](http://localhost:5173)。

### 3. 类型检查、单测与生产构建
```bash
npm run typecheck
npm test
npm run build
```

---

## ☁️ 部署至 Cloudflare Workers

### 方式 1：通过 GitHub Actions 自动部署（推荐）
推送至 `main` / `master` 分支时，`.github/workflows/deploy-cloudflare.yml` 自动执行：
1. `npx tsc --noEmit` + Python 标准单测 + `npm test` (Vitest 5)；
2. `npm run build` 生成 `dist/client`（SPA 静态资源）与 `dist/aqi_vibe`（Worker 产物及重定向配置）；
3. 通过 `cloudflare/wrangler-action@v3` 发布至 Cloudflare Workers（Assets + KV + R2 + Cron）。

### 方式 2：使用 Wrangler CLI 命令行部署
```bash
# 本地干跑校验配置与绑定
npm run build
npx wrangler deploy --dry-run

# 正式发布
npm run deploy
```

---

## 📂 项目目录结构

```
├── index.html              # SPA 根入口与首帧防闪烁偏好引导脚本
├── vite.config.ts          # Vite 8 + Tailwind v4 + React + Cloudflare 插件配置
├── wrangler.jsonc          # Cloudflare Workers / Assets / KV / R2 / Cron 配置
├── worker.ts               # Cloudflare Worker 边缘网关、代理与定时预热调度
├── app/
│   ├── main.tsx            # React 19 + React Router 8 SPA 挂载与路由级懒加载
│   ├── page.tsx            # 实时总览大盘 (/)
│   ├── map/page.tsx        # 全景地图大屏 (/map)
│   ├── history/page.tsx    # 历史深度透视与日历图 (/history)
│   ├── compare/page.tsx    # 全球多城沙盘对比 (/compare)
│   └── globals.css         # Tailwind CSS v4 (@theme + @layer base) 全局样式
├── components/
│   ├── Navbar.tsx          # 顶部导航与标准切换开关
│   ├── Footer.tsx          # 底部多源数据合规与归属
│   ├── StandardContext.tsx # 国标/美标与城市关注列表全局状态
│   ├── ResponsiveEChart.tsx# 原生 ECharts 5 响应式封装与触屏交互修正
│   ├── AirMap.tsx          # Leaflet 瓦片地图与站点打点（按需懒加载）
│   ├── TrendChart.tsx      # 24 小时逐小时折线图
│   ├── CalendarHeatmap.tsx # 365 天时间机器日历热力图
│   └── AnnualTrendChart.tsx# 10 年年际改善与优良率图表
├── lib/
│   ├── aqi-calculator.ts   # 国标 HJ 633 & 美标 EPA 2024 断点计算核心
│   ├── types.ts            # 全局 TypeScript 接口定义
│   ├── constants/          # 城市、国家与热城元数据字典
│   ├── datasources/        # 多源调度器、熔断器与时效判定引擎
│   ├── services/           # WAQI、历史归档与边缘排行聚合服务
│   └── worker/             # Worker 路由处理（代理、R2 历史、边缘缓存）
├── scripts/                # Python 历史同步、科学口径回填与 R2 运维脚本
└── tests/                  # Vitest 5 与 Python 标准口径自动化回归测试
```
