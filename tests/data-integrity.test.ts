import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { CITIES_REGISTRY } from '@/lib/constants/cities';

describe('Repository Data Integrity Guard', () => {
  const root = process.cwd();
  const dataSummaryPath = path.join(root, 'data', 'processed', 'history_summary.json');
  const publicSummaryPath = path.join(root, 'public', 'data', 'history_summary.json');
  const historyDir = path.join(root, 'public', 'data', 'history');
  const hasLocalArchive =
    fs.existsSync(publicSummaryPath) &&
    fs.existsSync(historyDir) &&
    fs.readdirSync(historyDir).some((f) => f.endsWith('.json'));

  it('has unique IDs across CITIES_REGISTRY', () => {
    const ids = CITIES_REGISTRY.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('contains authoritative city population without legacy synthetic fallbacks', () => {
    const globalFallbackCount = CITIES_REGISTRY.filter(
      (c) => !c.isDomestic && c.population === 450000
    ).length;
    const domesticFallbackCount = CITIES_REGISTRY.filter(
      (c) => c.isDomestic && c.population === 2500000
    ).length;
    expect(globalFallbackCount).toBe(0);
    expect(domesticFallbackCount).toBe(0);

    for (const c of CITIES_REGISTRY) {
      expect(typeof c.population === 'number' && Number.isFinite(c.population) && c.population > 0).toBe(true);
      if (c.populationScope !== undefined) {
        expect(c.populationScope).toBe('metro');
        expect(c.isDomestic).toBe(false);
      }
    }

    const harbin = CITIES_REGISTRY.find((c) => c.id === 'cn-harbin');
    expect(harbin?.population).toBeGreaterThan(9_000_000);
    expect(harbin?.population).toBeLessThan(10_000_000);

    const paris = CITIES_REGISTRY.find((c) => c.id === 'gl-paris');
    expect(paris?.populationScope).toBe('metro');
    expect(paris?.population).toBeGreaterThan(10_000_000);

    const sf = CITIES_REGISTRY.find((c) => c.id === 'gl-sanfrancisco');
    expect(sf?.populationScope).toBe('metro');
    expect(sf?.population).toBeGreaterThan(4_000_000);
  });

  it('keeps local history_summary.json copies in sync when present on disk', () => {
    if (!hasLocalArchive || !fs.existsSync(dataSummaryPath)) return;
    expect(fs.readFileSync(dataSummaryPath, 'utf-8')).toBe(fs.readFileSync(publicSummaryPath, 'utf-8'));
  });

  it('has zero orphan files in public/data/history/ and 1:1 coverage with history_summary.json when present', () => {
    if (!hasLocalArchive) return;
    const summary = JSON.parse(fs.readFileSync(publicSummaryPath, 'utf-8')) as Record<string, any[]>;
    const summaryFiles = new Set(
      Object.keys(summary).map((cid) => `${cid.replace(/[^a-zA-Z0-9_\-]/g, '_')}.json`)
    );
    const actualFiles = new Set(fs.readdirSync(historyDir));

    const orphans = Array.from(actualFiles).filter((fn) => !summaryFiles.has(fn));
    const missing = Array.from(summaryFiles).filter((fn) => !actualFiles.has(fn));

    expect(orphans).toEqual([]);
    expect(missing).toEqual([]);
  });

  it('includes pre-aggregated PM2.5-only annual stats when local history archive is present', () => {
    if (!hasLocalArchive) return;
    const summary = JSON.parse(fs.readFileSync(publicSummaryPath, 'utf-8')) as Record<string, any[]>;
    const beijing2025 = summary['cn-beijing']?.find((y) => y.year === 2025);
    expect(beijing2025).toBeDefined();
    expect(beijing2025.daysCount).toBe(365);
    expect(typeof beijing2025.goodDaysRatioPm25CN).toBe('number');
    expect(typeof beijing2025.goodDaysRatioPm25US).toBe('number');
    expect(typeof beijing2025.pollutedDaysPm25CN).toBe('number');
    expect(typeof beijing2025.pollutedDaysPm25US).toBe('number');
  });
});
