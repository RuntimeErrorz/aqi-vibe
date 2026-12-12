import type { Metadata, Viewport } from 'next';
import './globals.css';
import { StandardProvider } from '@/components/StandardContext';
import { Navbar } from '@/components/Navbar';
import { Footer } from '@/components/Footer';
import { DOMESTIC_CITY_COUNT, GLOBAL_CITY_COUNT } from '@/lib/constants/cities';

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 5,
  themeColor: '#0284c7',
};

export const metadata: Metadata = {
  title: 'AQI Vibe | 空气质量监测与历史统计',
  description: `高精度实时监控 ${DOMESTIC_CITY_COUNT} 座国内城市、${GLOBAL_CITY_COUNT} 座全球城市与 2026+ 国控站点，回溯 2014 年至今的长期环境数据趋势。支持中国国标 (HJ 633-2012) 与美国标准 (US EPA 2024) 一键切换。`,
  icons: {
    icon: [
      { url: '/icon.svg', type: 'image/svg+xml' },
      { url: '/favicon.ico', sizes: '32x32' },
    ],
    apple: [
      { url: '/apple-icon.svg', type: 'image/svg+xml' },
    ],
    shortcut: ['/icon.svg'],
  },
};

// 在浏览器首帧绘制前同步读取本地偏好写入 <html data-aqi-*>，彻底消灭顶栏按钮的预水合闪烁（蓝↔白 / 美标↔国标）
const PRE_HYDRATION_BOOTSTRAP_SCRIPT = `(function(){var r=document.documentElement;r.dataset.aqiOnlyPm25='true';r.dataset.aqiStandard='US';try{var p=localStorage.getItem('aqi_only_pm25_v2');if(p==='false')r.dataset.aqiOnlyPm25='false';var s=localStorage.getItem('aqi_standard_v2')||localStorage.getItem('aqi_standard');if(s==='CN')r.dataset.aqiStandard='CN';}catch(e){}})();`;

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{ __html: PRE_HYDRATION_BOOTSTRAP_SCRIPT }}
        />
      </head>
      <body className="min-h-screen flex flex-col bg-slate-50 text-slate-900 antialiased selection:bg-sky-500 selection:text-white">
        <StandardProvider>
          <Navbar />
          <main className="flex-1 flex flex-col min-h-0 w-full max-w-[1380px] mx-auto px-4 sm:px-6 lg:px-8 pt-2.5 pb-2 sm:pt-3 sm:pb-2.5">
            {children}
          </main>
          <Footer />
        </StandardProvider>
      </body>
    </html>
  );
}
