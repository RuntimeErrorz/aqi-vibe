import { Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import { Loader2 } from 'lucide-react';
import './globals.css';
import { StandardProvider } from '@/components/StandardContext';
import { Navbar } from '@/components/Navbar';
import { Footer } from '@/components/Footer';
import DashboardPage from './page';

const MapPage = lazy(() => import('./map/page'));
const HistoryPage = lazy(() => import('./history/page'));
const ComparePage = lazy(() => import('./compare/page'));

function RouteLoadingFallback() {
  return (
    <div className="min-h-[60vh] flex flex-col items-center justify-center space-y-3">
      <Loader2 className="w-8 h-8 animate-spin text-sky-600" />
      <p className="text-xs text-slate-500 font-medium">正在加载页面模块...</p>
    </div>
  );
}

function App() {
  return (
    <BrowserRouter>
      <StandardProvider>
        <Navbar />
        <main className="flex-1 flex flex-col min-h-0 w-full max-w-[1380px] mx-auto px-4 sm:px-6 lg:px-8 pt-2.5 pb-2 sm:pt-3 sm:pb-2.5">
          <Suspense fallback={<RouteLoadingFallback />}>
            <Routes>
              <Route path="/" element={<DashboardPage />} />
              <Route path="/map" element={<MapPage />} />
              <Route path="/history" element={<HistoryPage />} />
              <Route path="/compare" element={<ComparePage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </main>
        <Footer />
      </StandardProvider>
    </BrowserRouter>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
