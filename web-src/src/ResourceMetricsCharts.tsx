/**
 * Synchronized live Resource Usage SVG charts for Kubernetes Details Drawers
 * (Node, Pod, and Workloads), modeled after OpenIDEA's Services › Docker dashboard.
 */
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ResourceMetricsSample } from "./types";
import {
  buildSegmentedPaths,
  deriveResourceSeries,
  extractChartableVolumes,
  formatBinaryBytes,
  formatCpuAxisTick,
  formatCpuCores,
  formatDecimalBytes,
  formatLocalClock,
  formatPercentCompact,
  formatThroughputRate,
  METRICS_WINDOW_MS,
  niceAxisTicks,
  pressureForRatio,
  summarizeValues,
  type ChartVolumeEntry,
  type DerivedResourcePoint,
  type DiskCardMode,
  type ExtractedResourceLimits,
  type IoChartMode,
  type MemoryScaleMode,
  type MetricsTimeWindow,
  type PressureLevel,
} from "./resourceMetrics";

const PLOT_PAD = { left: 56, right: 8, top: 6, bottom: 16 };
const MIN_CPU_CEILING = 0.05; // 50m
const MIN_MEM_CEILING = 64 * 1024 * 1024; // 64 MiB
const MIN_FS_CEILING = 16 * 1024 * 1024; // 16 MiB
const MIN_IO_RATE_CEILING = 10_000; // 10 kB/s
const MIN_IO_TOTAL_CEILING = 1000;

const WINDOW_OPTIONS: ReadonlyArray<{ value: MetricsTimeWindow; label: string }> = [
  { value: "1m", label: "1m" },
  { value: "5m", label: "5m" },
  { value: "15m", label: "15m" },
];

const DISK_MODE_OPTIONS: ReadonlyArray<{ value: DiskCardMode; label: string }> = [
  { value: "fs", label: "FS" },
  { value: "io", label: "Disk I/O" },
];

const IO_MODE_OPTIONS: ReadonlyArray<{ value: IoChartMode; label: string }> = [
  { value: "rate", label: "Rate" },
  { value: "total", label: "Total" },
];

const MEM_SCALE_OPTIONS: ReadonlyArray<{ value: MemoryScaleMode; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "limit", label: "Limit" },
];

type SeriesTone = "primary" | "secondary" | "tertiary" | "quaternary" | "warn" | "danger";

const MULTI_VOL_TONES: readonly SeriesTone[] = ["primary", "secondary", "tertiary", "quaternary"];

interface ChartSeriesConfig {
  id: string;
  values: ReadonlyArray<number | null>;
  tone: SeriesTone;
  dashed?: boolean;
  fill?: boolean;
}

interface MetricChartCardProps {
  title: string;
  titleExtra?: React.ReactNode;
  primaryValue: string;
  primaryLevel?: PressureLevel;
  subText: string | null;
  legend?: ReadonlyArray<{ label: string; tone: SeriesTone; dashed?: boolean }>;
  emptyMessage?: string | null;
  points: readonly DerivedResourcePoint[];
  series: readonly ChartSeriesConfig[];
  ticks: readonly number[];
  formatTick: (v: number) => string;
  referenceLine?: { value: number; label: string; level?: PressureLevel } | null;
  activeIndex: number | null;
  onHoverIndex: (idx: number | null) => void;
}

function SegmentedPills<T extends string>({
  value,
  options,
  ariaLabel,
  onChange,
}: {
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  ariaLabel: string;
  onChange: (next: T) => void;
}) {
  return (
    <div className="fl-stats-segmented" role="group" aria-label={ariaLabel}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          className={`fl-stats-seg-btn${value === opt.value ? " active" : ""}`}
          aria-pressed={value === opt.value}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

function MetricChartCard({
  title,
  titleExtra,
  primaryValue,
  primaryLevel = "normal",
  subText,
  legend,
  emptyMessage,
  points,
  series,
  ticks,
  formatTick,
  referenceLine,
  activeIndex,
  onHoverIndex,
}: MetricChartCardProps) {
  const plotHostRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 260, h: 78 });

  useLayoutEffect(() => {
    const el = plotHostRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) setSize({ w, h });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const plotW = Math.max(1, size.w - PLOT_PAD.left - PLOT_PAD.right);
  const plotH = Math.max(1, size.h - PLOT_PAD.top - PLOT_PAD.bottom);
  const baselineY = PLOT_PAD.top + plotH;
  const maxTick = ticks[ticks.length - 1] ?? 1;

  const xMin = points.length > 0 ? points[0].sample.timestamp_ms : 0;
  const xMax =
    points.length >= 2
      ? Math.max(points[points.length - 1].sample.timestamp_ms, xMin + 1000)
      : xMin + 1000;

  const xAtIndex = useCallback(
    (idx: number): number => {
      if (points.length <= 1) return PLOT_PAD.left + plotW;
      const ts = points[idx].sample.timestamp_ms;
      return PLOT_PAD.left + ((ts - xMin) / (xMax - xMin)) * plotW;
    },
    [points, plotW, xMin, xMax],
  );

  const yAtValue = useCallback(
    (v: number): number => {
      const ratio = maxTick > 0 ? Math.min(1, Math.max(0, v / maxTick)) : 0;
      return PLOT_PAD.top + plotH * (1 - ratio);
    },
    [maxTick, plotH],
  );

  const hasAnyPlotValue = useMemo(
    () => series.some((s) => s.values.some((v) => v !== null && Number.isFinite(v))),
    [series],
  );

  const renderedSeries = useMemo(
    () =>
      series.map((s) => ({
        config: s,
        paths: buildSegmentedPaths(
          points.map((pt, idx) => {
            const val = s.values[idx] ?? null;
            return {
              x: xAtIndex(idx),
              y: val !== null && Number.isFinite(val) ? yAtValue(val) : null,
              gapBefore: pt.gapBefore,
            };
          }),
          baselineY,
        ),
      })),
    [series, points, xAtIndex, yAtValue, baselineY],
  );

  const xLabels = useMemo(() => {
    if (points.length === 0) return [];
    const spanMs = xMax - xMin;
    if (points.length === 1 || spanMs < 1000) {
      return [
        {
          x: PLOT_PAD.left + plotW,
          text: formatLocalClock(points[points.length - 1].sample.timestamp_ms),
          anchor: "end" as const,
        },
      ];
    }
    const maxSlots = plotW >= 280 ? 4 : 3;
    const distinctSeconds = Math.max(1, Math.floor(spanMs / 1000));
    const tickCount = Math.min(maxSlots, distinctSeconds + 1);
    const out: Array<{ x: number; text: string; anchor: "start" | "middle" | "end" }> = [];
    for (let i = 0; i < tickCount; i++) {
      const ratio = tickCount === 1 ? 1 : i / (tickCount - 1);
      const ts = Math.round(xMin + ratio * spanMs);
      const text = formatLocalClock(ts);
      if (out.length > 0 && out[out.length - 1].text === text) continue;
      const anchor = i === 0 ? "start" : i === tickCount - 1 ? "end" : "middle";
      out.push({ x: PLOT_PAD.left + ratio * plotW, text, anchor });
    }
    return out;
  }, [points, plotW, xMin, xMax]);

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!points.length) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    if (px < PLOT_PAD.left - 4 || px > PLOT_PAD.left + plotW + 4) {
      onHoverIndex(null);
      return;
    }
    if (points.length === 1) {
      onHoverIndex(0);
      return;
    }
    const ratio = Math.min(1, Math.max(0, (px - PLOT_PAD.left) / plotW));
    const targetTs = xMin + ratio * (xMax - xMin);
    let lo = 0;
    let hi = points.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (points[mid].sample.timestamp_ms < targetTs) lo = mid + 1;
      else hi = mid;
    }
    let best = lo;
    if (lo > 0) {
      const dPrev = Math.abs(points[lo - 1].sample.timestamp_ms - targetTs);
      const dCurr = Math.abs(points[lo].sample.timestamp_ms - targetTs);
      if (dPrev < dCurr) best = lo - 1;
    }
    onHoverIndex(best);
  };

  const showRefLine =
    referenceLine &&
    Number.isFinite(referenceLine.value) &&
    referenceLine.value > 0 &&
    referenceLine.value <= maxTick * 1.001;
  const refY = showRefLine ? yAtValue(referenceLine.value) : 0;

  const crosshairX =
    activeIndex !== null && activeIndex >= 0 && activeIndex < points.length ? xAtIndex(activeIndex) : null;

  return (
    <div className="fl-stats-card" role="group" aria-label={title}>
      <div className="fl-stats-card-top">
        <span className="fl-stats-card-title-group">
          <span className="fl-stats-card-title">{title}</span>
          {titleExtra}
        </span>
        <span
          className={`fl-stats-card-value${
            primaryLevel === "danger" ? " danger" : primaryLevel === "warn" ? " warn" : ""
          }`}
          title={primaryValue}
        >
          {primaryValue}
        </span>
      </div>
      <div className="fl-stats-card-sub">
        <span className="fl-stats-card-meta" title={subText ?? undefined}>
          {subText ?? "\u00A0"}
        </span>
        {legend && legend.length > 0 && (
          <span className="fl-stats-legend" aria-hidden="true">
            {legend.map((item) => (
              <span key={item.label} className="fl-stats-legend-item">
                <span
                  className={`fl-stats-swatch ${item.tone}${item.dashed ? " dashed" : ""}`}
                />
                <span>{item.label}</span>
              </span>
            ))}
          </span>
        )}
      </div>

      <div ref={plotHostRef} className="fl-stats-plot-host">
        {emptyMessage ? (
          <div className="fl-stats-empty-plot">{emptyMessage}</div>
        ) : points.length === 0 || !hasAnyPlotValue ? (
          <div className="fl-stats-empty-plot">Collecting samples…</div>
        ) : (
          <svg
            className="fl-stats-svg"
            width={size.w}
            height={size.h}
            role="img"
            aria-label={`${title}: ${primaryValue}`}
            onPointerMove={handlePointerMove}
            onPointerLeave={() => onHoverIndex(null)}
          >
            {ticks.map((tickVal) => {
              const y = yAtValue(tickVal);
              return (
                <g key={tickVal}>
                  <line
                    className="fl-chart-grid-line"
                    x1={PLOT_PAD.left}
                    x2={PLOT_PAD.left + plotW}
                    y1={y}
                    y2={y}
                  />
                  <text
                    className="fl-chart-axis-label"
                    x={PLOT_PAD.left - 5}
                    y={y}
                    textAnchor="end"
                    dominantBaseline="middle"
                  >
                    {formatTick(tickVal)}
                  </text>
                </g>
              );
            })}

            {showRefLine && (
              <g>
                <line
                  className={`fl-chart-ref-line${
                    referenceLine.level === "danger"
                      ? " danger"
                      : referenceLine.level === "warn"
                        ? " warn"
                        : ""
                  }`}
                  x1={PLOT_PAD.left}
                  x2={PLOT_PAD.left + plotW}
                  y1={refY}
                  y2={refY}
                />
                <text
                  className="fl-chart-ref-label"
                  x={PLOT_PAD.left + plotW - 2}
                  y={Math.max(PLOT_PAD.top + 8, refY - 3)}
                  textAnchor="end"
                >
                  {referenceLine.label}
                </text>
              </g>
            )}

            {renderedSeries.map(({ config, paths }) => (
              <g key={config.id}>
                {config.fill && paths.area && (
                  <path className={`fl-chart-area ${config.tone}`} d={paths.area} />
                )}
                {paths.line && (
                  <path
                    className={`fl-chart-stroke ${config.tone}${config.dashed ? " dashed" : ""}`}
                    d={paths.line}
                  />
                )}
                {paths.isolated.map((pt, i) => (
                  <circle key={i} className={`fl-chart-dot ${config.tone}`} cx={pt.x} cy={pt.y} r={2.5} />
                ))}
              </g>
            ))}

            {crosshairX !== null && activeIndex !== null && (
              <g>
                <line
                  className="fl-chart-crosshair"
                  x1={crosshairX}
                  x2={crosshairX}
                  y1={PLOT_PAD.top}
                  y2={baselineY}
                />
                {series.map((s) => {
                  const val = s.values[activeIndex] ?? null;
                  if (val === null || !Number.isFinite(val)) return null;
                  return (
                    <circle
                      key={s.id}
                      className={`fl-chart-crosshair-dot ${s.tone}`}
                      cx={crosshairX}
                      cy={yAtValue(val)}
                      r={3}
                    />
                  );
                })}
              </g>
            )}

            {xLabels.map((lbl, idx) => (
              <text
                key={idx}
                className="fl-chart-axis-label"
                x={lbl.x}
                y={size.h - 3}
                textAnchor={lbl.anchor}
              >
                {lbl.text}
              </text>
            ))}
          </svg>
        )}
      </div>
    </div>
  );
}

export interface ResourceMetricsChartsProps {
  kind: string;
  drawerJson: any | null;
  samples: readonly ResourceMetricsSample[];
  loading: boolean;
  paused: boolean;
  timeWindow: MetricsTimeWindow;
  diskMode: DiskCardMode;
  selectedVolume: string;
  ioMode: IoChartMode;
  memoryScale: MemoryScaleMode;
  limits: ExtractedResourceLimits;
  onTimeWindowChange: (next: MetricsTimeWindow) => void;
  onDiskModeChange: (next: DiskCardMode) => void;
  onSelectVolume: (next: string) => void;
  onIoModeChange: (next: IoChartMode) => void;
  onMemoryScaleChange: (next: MemoryScaleMode) => void;
  onTogglePause: () => void;
  onClear: () => void;
}

export function ResourceMetricsCharts({
  kind,
  drawerJson,
  samples,
  loading,
  paused,
  timeWindow,
  diskMode,
  selectedVolume,
  ioMode,
  memoryScale,
  limits,
  onTimeWindowChange,
  onDiskModeChange,
  onSelectVolume,
  onIoModeChange,
  onMemoryScaleChange,
  onTogglePause,
  onClear,
}: ResourceMetricsChartsProps) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [keyboardIndex, setKeyboardIndex] = useState<number | null>(null);

  const isPodOrNode = kind === "Pod" || kind === "Node";
  const { points } = useMemo(
    () => deriveResourceSeries(samples, METRICS_WINDOW_MS[timeWindow]),
    [samples, timeWindow],
  );

  const rawActiveIndex = hoverIndex ?? keyboardIndex;
  const activeIndex =
    rawActiveIndex !== null && rawActiveIndex >= 0 && rawActiveIndex < points.length ? rawActiveIndex : null;
  const displayPoint = activeIndex !== null ? points[activeIndex] : (points[points.length - 1] ?? null);
  const displaySample = displayPoint?.sample ?? null;
  const latestSample = samples.length > 0 ? samples[samples.length - 1] : null;
  const allUnavailable = samples.length > 0 && samples.every((s) => s.source === "unavailable");

  // 1. CPU series
  const cpuValues = useMemo(
    () => points.map((p) => (typeof p.sample.cpu_cores === "number" ? p.sample.cpu_cores : null)),
    [points],
  );
  const cpuSummary = useMemo(() => summarizeValues(cpuValues), [cpuValues]);
  const cpuRefVal = limits.cpuLimitCores ?? limits.cpuRequestCores;
  const cpuCeiling = useMemo(() => {
    const peak = cpuSummary.peak ?? 0;
    let ceil = Math.max(MIN_CPU_CEILING, peak * 1.25);
    if (cpuRefVal && peak >= cpuRefVal * 0.6) ceil = Math.max(ceil, cpuRefVal);
    return ceil;
  }, [cpuSummary.peak, cpuRefVal]);
  const cpuTicks = useMemo(() => niceAxisTicks(cpuCeiling, 3, 10), [cpuCeiling]);
  const cpuPct =
    displaySample && typeof displaySample.cpu_cores === "number" && cpuRefVal && cpuRefVal > 0
      ? (displaySample.cpu_cores / cpuRefVal) * 100
      : 0;
  const cpuLevel = pressureForRatio(cpuPct);
  const cpuValueText =
    displaySample && typeof displaySample.cpu_cores === "number"
      ? cpuRefVal
        ? `${formatCpuCores(displaySample.cpu_cores)} / ${formatCpuCores(cpuRefVal)} (${formatPercentCompact(cpuPct)})`
        : formatCpuCores(displaySample.cpu_cores)
      : "—";
  const cpuSubParts: string[] = [];
  if (cpuSummary.peak !== null && cpuSummary.avg !== null && points.length >= 2) {
    cpuSubParts.push(`Peak ${formatCpuCores(cpuSummary.peak)} · Avg ${formatCpuCores(cpuSummary.avg)}`);
  }
  if (limits.cpuLimitCores && limits.cpuLimitLabel) {
    cpuSubParts.push(`${limits.cpuLimitLabel}: ${formatCpuCores(limits.cpuLimitCores)}`);
  } else if (limits.cpuRequestCores) {
    cpuSubParts.push(`Request: ${formatCpuCores(limits.cpuRequestCores)}`);
  }
  const cpuSubText = cpuSubParts.length > 0 ? cpuSubParts.join(" · ") : null;

  // 2. Memory series
  const memValues = useMemo(
    () => points.map((p) => (typeof p.sample.mem_used_bytes === "number" ? p.sample.mem_used_bytes : null)),
    [points],
  );
  const memSummary = useMemo(() => summarizeValues(memValues), [memValues]);
  const memRefVal = limits.memLimitBytes ?? limits.memRequestBytes;
  const hasMemLimit = Boolean(memRefVal && memRefVal > 0);
  const memCeiling = useMemo(() => {
    const peak = memSummary.peak ?? 0;
    if (memRefVal && memRefVal > 0 && (memoryScale === "limit" || peak >= memRefVal * 0.6)) {
      return Math.max(memRefVal, peak);
    }
    return Math.max(MIN_MEM_CEILING, peak * 1.25);
  }, [memSummary.peak, memRefVal, memoryScale]);
  const memTicks = useMemo(() => niceAxisTicks(memCeiling, 3, 1024), [memCeiling]);
  const memPct =
    displaySample && typeof displaySample.mem_used_bytes === "number" && memRefVal && memRefVal > 0
      ? (displaySample.mem_used_bytes / memRefVal) * 100
      : 0;
  const memLevel = pressureForRatio(memPct);
  const memValueText =
    displaySample && typeof displaySample.mem_used_bytes === "number"
      ? memRefVal
        ? `${formatBinaryBytes(displaySample.mem_used_bytes)} / ${formatBinaryBytes(memRefVal)} (${formatPercentCompact(memPct)})`
        : formatBinaryBytes(displaySample.mem_used_bytes)
      : "—";
  const memSubParts: string[] = [];
  if (memSummary.peak !== null && points.length >= 2) {
    memSubParts.push(`Peak ${formatBinaryBytes(memSummary.peak)}`);
  }
  if (limits.memLimitBytes && limits.memLimitLabel) {
    memSubParts.push(`${limits.memLimitLabel}: ${formatBinaryBytes(limits.memLimitBytes)}`);
  } else if (limits.memRequestBytes) {
    memSubParts.push(`Request: ${formatBinaryBytes(limits.memRequestBytes)}`);
  }
  const memSubText = memSubParts.length > 0 ? memSubParts.join(" · ") : null;

  // 3. Multi-volume Filesystem usage OR Disk I/O (Node & Pod)
  const latestVolumes = useMemo(
    () => extractChartableVolumes(kind, latestSample, drawerJson, limits.fsLimitBytes),
    [kind, latestSample, drawerJson, limits.fsLimitBytes],
  );
  const displayVolumes = useMemo(
    () => extractChartableVolumes(kind, displaySample, drawerJson, limits.fsLimitBytes),
    [kind, displaySample, drawerJson, limits.fsLimitBytes],
  );
  const hasMultipleVolumes = latestVolumes.length > 1;
  const effectiveSelectedVol =
    selectedVolume !== "all" && latestVolumes.some((v) => v.id === selectedVolume)
      ? selectedVolume
      : hasMultipleVolumes
        ? "all"
        : (latestVolumes[0]?.id ?? "all");
  const isMultiPctMode = hasMultipleVolumes && effectiveSelectedVol === "all";

  // Precompute per-point volume map once for smooth scrubbing
  const pointVolumeMaps = useMemo(() => {
    return points.map((p) => {
      const entries = extractChartableVolumes(kind, p.sample, drawerJson, limits.fsLimitBytes);
      const map = new Map<string, ChartVolumeEntry>();
      for (const e of entries) map.set(e.id, e);
      return map;
    });
  }, [points, kind, drawerJson, limits.fsLimitBytes]);

  // Top 4 hottest volumes plotted in `All (%)` multi-volume overlay mode
  const multiPlottedVolumes = useMemo(() => latestVolumes.slice(0, 4), [latestVolumes]);
  const multiFsSeries: ChartSeriesConfig[] = useMemo(() => {
    if (!isMultiPctMode) return [];
    return multiPlottedVolumes.map((vol, idx) => ({
      id: `vol-${vol.id}`,
      values: pointVolumeMaps.map((m) => m.get(vol.id)?.pct ?? null),
      tone: MULTI_VOL_TONES[idx % MULTI_VOL_TONES.length],
      dashed: idx >= 2,
      fill: idx === 0,
    }));
  }, [isMultiPctMode, multiPlottedVolumes, pointVolumeMaps]);
  const multiFsPeakPct = useMemo(() => {
    let peak = 0;
    for (const s of multiFsSeries) {
      const p = summarizeValues(s.values).peak ?? 0;
      if (p > peak) peak = p;
    }
    return peak;
  }, [multiFsSeries]);
  const multiFsCeiling = useMemo(() => {
    if (multiFsPeakPct >= 60) return 100;
    return Math.min(100, Math.max(20, multiFsPeakPct * 1.35));
  }, [multiFsPeakPct]);
  const multiFsTicks = useMemo(() => niceAxisTicks(multiFsCeiling, 3, 10), [multiFsCeiling]);
  const hottestDisplayVol = displayVolumes[0] ?? null;
  const multiFsPct = hottestDisplayVol?.pct ?? 0;
  const multiFsLevel = pressureForRatio(multiFsPct);
  const multiFsValueText = hottestDisplayVol
    ? `${formatPercentCompact(multiFsPct)} (${hottestDisplayVol.label})`
    : "—";
  const multiFsSubText = hottestDisplayVol
    ? `${formatBinaryBytes(hottestDisplayVol.usedBytes)}${
        hottestDisplayVol.capacityBytes ? ` / ${formatBinaryBytes(hottestDisplayVol.capacityBytes)}` : ""
      }${latestVolumes.length > 4 ? ` · +${latestVolumes.length - 4} more` : ""}`
    : null;
  const multiFsLegend = useMemo(
    () =>
      multiPlottedVolumes.map((v, idx) => ({
        label: v.label.length > 14 ? `${v.label.slice(0, 12)}…` : v.label,
        tone: MULTI_VOL_TONES[idx % MULTI_VOL_TONES.length],
        dashed: idx >= 2,
      })),
    [multiPlottedVolumes],
  );

  // Single-volume byte mode (when only 1 volume exists OR user selected a specific volume)
  const focusedDisplayVol = useMemo(
    () =>
      displayVolumes.find((v) => v.id === effectiveSelectedVol) ??
      displayVolumes[0] ??
      null,
    [displayVolumes, effectiveSelectedVol],
  );
  const fsSingleValues = useMemo(
    () =>
      pointVolumeMaps.map((m) => {
        const entry = m.get(effectiveSelectedVol);
        return entry ? entry.usedBytes : null;
      }),
    [pointVolumeMaps, effectiveSelectedVol],
  );
  const fsSummary = useMemo(() => summarizeValues(fsSingleValues), [fsSingleValues]);
  const fsCapBytes =
    focusedDisplayVol?.capacityBytes ??
    (kind === "Node" ? (displaySample?.fs_capacity_bytes ?? limits.fsLimitBytes ?? null) : (limits.fsLimitBytes ?? null));
  const fsCeiling = useMemo(() => {
    const peak = fsSummary.peak ?? 0;
    if (fsCapBytes && fsCapBytes > 0 && (kind === "Node" || peak >= fsCapBytes * 0.6)) {
      return Math.max(fsCapBytes, peak);
    }
    return Math.max(MIN_FS_CEILING, peak * 1.25);
  }, [fsSummary.peak, fsCapBytes, kind]);
  const fsTicks = useMemo(() => niceAxisTicks(fsCeiling, 3, 1024), [fsCeiling]);
  const fsPct =
    focusedDisplayVol && fsCapBytes && fsCapBytes > 0
      ? (focusedDisplayVol.usedBytes / fsCapBytes) * 100
      : 0;
  const fsLevel = pressureForRatio(fsPct);
  const fsValueText = focusedDisplayVol
    ? fsCapBytes && fsCapBytes > 0
      ? `${formatBinaryBytes(focusedDisplayVol.usedBytes)} / ${formatBinaryBytes(fsCapBytes)} (${formatPercentCompact(fsPct)})`
      : formatBinaryBytes(focusedDisplayVol.usedBytes)
    : "—";
  const fsSubParts: string[] = [];
  if (focusedDisplayVol) fsSubParts.push(focusedDisplayVol.label);
  if (kind === "Pod" && effectiveSelectedVol === "ephemeral-storage") {
    if (typeof displaySample?.fs_rootfs_bytes === "number") {
      fsSubParts.push(`rootfs ${formatBinaryBytes(displaySample.fs_rootfs_bytes)}`);
    }
    if (typeof displaySample?.fs_logs_bytes === "number") {
      fsSubParts.push(`logs ${formatBinaryBytes(displaySample.fs_logs_bytes)}`);
    }
  }
  const fsSubText = fsSubParts.length > 0 ? fsSubParts.join(" · ") : null;

  const volumeSelectorNode = hasMultipleVolumes ? (
    <select
      className="fl-stats-vol-select"
      aria-label="Select filesystem volume"
      value={effectiveSelectedVol}
      onChange={(e) => onSelectVolume(e.target.value)}
      onClick={(e) => e.stopPropagation()}
    >
      <option value="all">{`All (${latestVolumes.length}) %`}</option>
      {latestVolumes.map((v) => (
        <option key={v.id} value={v.id}>
          {`${v.label}${v.pct !== null ? ` (${v.pct.toFixed(0)}%)` : ""}`}
        </option>
      ))}
    </select>
  ) : null;

  // Disk I/O series (when diskMode === "io")
  const diskReadValues = useMemo(
    () =>
      points.map((p) =>
        ioMode === "rate"
          ? p.diskReadRate
          : typeof p.sample.disk_read_bytes === "number"
            ? p.sample.disk_read_bytes
            : null,
      ),
    [points, ioMode],
  );
  const diskWriteValues = useMemo(
    () =>
      points.map((p) =>
        ioMode === "rate"
          ? p.diskWriteRate
          : typeof p.sample.disk_write_bytes === "number"
            ? p.sample.disk_write_bytes
            : null,
      ),
    [points, ioMode],
  );
  const diskIoPeak = Math.max(summarizeValues(diskReadValues).peak ?? 0, summarizeValues(diskWriteValues).peak ?? 0);
  const diskIoCeiling =
    ioMode === "rate"
      ? Math.max(MIN_IO_RATE_CEILING, diskIoPeak * 1.2)
      : Math.max(MIN_IO_TOTAL_CEILING, diskIoPeak * 1.15);
  const diskIoTicks = useMemo(() => niceAxisTicks(diskIoCeiling, 3, 1000), [diskIoCeiling]);
  const diskIoTotalStr =
    displaySample &&
    typeof displaySample.disk_read_bytes === "number" &&
    typeof displaySample.disk_write_bytes === "number"
      ? `${formatDecimalBytes(displaySample.disk_read_bytes)} / ${formatDecimalBytes(displaySample.disk_write_bytes)}`
      : null;
  const hasDiskIoRates =
    displayPoint !== null && (displayPoint.diskReadRate !== null || displayPoint.diskWriteRate !== null);
  const diskIoRateStr = hasDiskIoRates
    ? `R ${formatThroughputRate(displayPoint.diskReadRate)} · W ${formatThroughputRate(displayPoint.diskWriteRate)}`
    : null;
  const diskIoValueText =
    ioMode === "rate" ? (diskIoRateStr ?? diskIoTotalStr ?? "—") : (diskIoTotalStr ?? "—");
  const diskIoSubText =
    ioMode === "rate" ? (diskIoTotalStr ? `Total ${diskIoTotalStr}` : null) : diskIoRateStr;

  // 4. Network I/O series (Node & Pod)
  const netRxValues = useMemo(
    () =>
      points.map((p) =>
        ioMode === "rate"
          ? p.netRxRate
          : typeof p.sample.net_rx_bytes === "number"
            ? p.sample.net_rx_bytes
            : null,
      ),
    [points, ioMode],
  );
  const netTxValues = useMemo(
    () =>
      points.map((p) =>
        ioMode === "rate"
          ? p.netTxRate
          : typeof p.sample.net_tx_bytes === "number"
            ? p.sample.net_tx_bytes
            : null,
      ),
    [points, ioMode],
  );
  const netPeak = Math.max(summarizeValues(netRxValues).peak ?? 0, summarizeValues(netTxValues).peak ?? 0);
  const netCeiling =
    ioMode === "rate"
      ? Math.max(MIN_IO_RATE_CEILING, netPeak * 1.2)
      : Math.max(MIN_IO_TOTAL_CEILING, netPeak * 1.15);
  const netTicks = useMemo(() => niceAxisTicks(netCeiling, 3, 1000), [netCeiling]);
  const netTotalStr =
    displaySample && typeof displaySample.net_rx_bytes === "number" && typeof displaySample.net_tx_bytes === "number"
      ? `${formatDecimalBytes(displaySample.net_rx_bytes)} / ${formatDecimalBytes(displaySample.net_tx_bytes)}`
      : null;
  const hasNetRates = displayPoint !== null && (displayPoint.netRxRate !== null || displayPoint.netTxRate !== null);
  const netRateStr = hasNetRates
    ? `↓ ${formatThroughputRate(displayPoint.netRxRate)} · ↑ ${formatThroughputRate(displayPoint.netTxRate)}`
    : null;
  const netValueText = ioMode === "rate" ? (netRateStr ?? netTotalStr ?? "—") : (netTotalStr ?? "—");
  const netSubText = ioMode === "rate" ? (netTotalStr ? `Total ${netTotalStr}` : null) : netRateStr;

  const kubeletUnavailableMsg =
    latestSample && latestSample.source === "metrics-api"
      ? latestSample.note || "Requires nodes/proxy RBAC"
      : null;

  const handleGridKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === " ") {
      e.preventDefault();
      onTogglePause();
      return;
    }
    if (!points.length) return;
    if (e.key === "Escape") {
      setKeyboardIndex(null);
      setHoverIndex(null);
      return;
    }
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setKeyboardIndex(Math.max(0, (keyboardIndex ?? points.length - 1) - 1));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setKeyboardIndex(
        keyboardIndex === null ? points.length - 1 : Math.min(points.length - 1, keyboardIndex + 1),
      );
    } else if (e.key === "Home") {
      e.preventDefault();
      setKeyboardIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setKeyboardIndex(points.length - 1);
    }
  };

  const scrubbedClock =
    activeIndex !== null && displaySample ? formatLocalClock(displaySample.timestamp_ms) : null;
  const cpuTone: ChartSeriesConfig["tone"] =
    cpuLevel === "danger" ? "danger" : cpuLevel === "warn" ? "warn" : "primary";
  const memTone: ChartSeriesConfig["tone"] =
    memLevel === "danger" ? "danger" : memLevel === "warn" ? "warn" : "primary";
  const fsTone: ChartSeriesConfig["tone"] =
    fsLevel === "danger" ? "danger" : fsLevel === "warn" ? "warn" : "primary";

  const statusToneClass = allUnavailable ? "muted" : paused ? "warn" : "ok";
  const statusLabel = allUnavailable ? "Unavailable" : paused ? "Paused" : "Live";

  return (
    <div className="fl-resource-metrics-section">
      <div className="fl-resource-banner">
        <span className="fl-resource-banner-left">
          <span className="fl-resource-banner-title">Resource Usage</span>
          <span className="fl-stats-status-badge">
            <span className={`fl-stats-dot ${statusToneClass}`} aria-hidden="true" />
            <span>{statusLabel}</span>
          </span>
          {!isPodOrNode && typeof displaySample?.pod_count === "number" && (
            <span className="fl-stats-meta-pill">
              {displaySample.pod_count === 1 ? "1 pod" : `${displaySample.pod_count} pods`}
            </span>
          )}
          {latestSample && latestSample.source !== "unavailable" && (
            <span className="fl-stats-meta-pill" title={`Metrics source: ${latestSample.source}`}>
              {latestSample.source}
            </span>
          )}
          {scrubbedClock && (
            <span className="fl-stats-scrub-time" aria-live="polite">
              {scrubbedClock}
            </span>
          )}
        </span>

        <span className="fl-resource-banner-controls">
          <SegmentedPills
            value={timeWindow}
            options={WINDOW_OPTIONS}
            ariaLabel="Time window"
            onChange={(next) => {
              setHoverIndex(null);
              setKeyboardIndex(null);
              onTimeWindowChange(next);
            }}
          />
          {isPodOrNode && (
            <SegmentedPills
              value={diskMode}
              options={DISK_MODE_OPTIONS}
              ariaLabel="Disk chart mode"
              onChange={onDiskModeChange}
            />
          )}
          {isPodOrNode && (
            <SegmentedPills
              value={ioMode}
              options={IO_MODE_OPTIONS}
              ariaLabel="I/O chart mode"
              onChange={onIoModeChange}
            />
          )}
          {hasMemLimit && (
            <SegmentedPills
              value={memoryScale}
              options={MEM_SCALE_OPTIONS}
              ariaLabel="Memory scale"
              onChange={onMemoryScaleChange}
            />
          )}
          <button
            type="button"
            className="fl-stats-icon-btn"
            title={paused ? "Resume live metrics (Space)" : "Pause live metrics (Space)"}
            aria-label={paused ? "Resume live metrics" : "Pause live metrics"}
            aria-pressed={paused}
            onClick={onTogglePause}
          >
            {paused ? (
              <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <path d="M4.5 3.2v9.6l8-4.8-8-4.8z" />
              </svg>
            ) : (
              <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <path d="M4.5 3h2.5v10H4.5V3zm4.5 0h2.5v10H9V3z" />
              </svg>
            )}
          </button>
          <button
            type="button"
            className="fl-stats-icon-btn"
            title="Clear metrics history"
            aria-label="Clear metrics history"
            disabled={samples.length === 0}
            onClick={() => {
              setHoverIndex(null);
              setKeyboardIndex(null);
              onClear();
            }}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <path d="M3.5 8a4.5 4.5 0 1 1 1.3 3.2" strokeLinecap="round" />
              <path d="M3.5 4.5v3.5H7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </span>
      </div>

      {loading && samples.length === 0 ? (
        <div className="fl-stats-empty-banner">Collecting live metrics…</div>
      ) : allUnavailable ? (
        <div className="fl-stats-empty-banner">
          {`ⓘ ${latestSample?.note || "Metrics not available at the moment"}`}
        </div>
      ) : (
        <div
          className="fl-stats-grid-wrap"
          tabIndex={0}
          role="region"
          aria-label={`${kind} resource metrics`}
          onKeyDown={handleGridKeyDown}
          onBlur={() => setKeyboardIndex(null)}
        >
          <div className="fl-stats-grid">
            <MetricChartCard
              title="CPU"
              primaryValue={cpuValueText}
              primaryLevel={cpuLevel}
              subText={cpuSubText}
              points={points}
              series={[{ id: "cpu", values: cpuValues, tone: cpuTone, fill: true }]}
              ticks={cpuTicks}
              formatTick={formatCpuAxisTick}
              referenceLine={
                cpuRefVal && limits.cpuLimitLabel
                  ? { value: cpuRefVal, label: limits.cpuLimitLabel, level: cpuLevel }
                  : null
              }
              activeIndex={activeIndex}
              onHoverIndex={setHoverIndex}
            />

            <MetricChartCard
              title="Memory"
              primaryValue={memValueText}
              primaryLevel={memLevel}
              subText={memSubText}
              points={points}
              series={[{ id: "mem", values: memValues, tone: memTone, fill: true }]}
              ticks={memTicks}
              formatTick={formatBinaryBytes}
              referenceLine={
                memRefVal && limits.memLimitLabel
                  ? { value: memRefVal, label: limits.memLimitLabel, level: memLevel }
                  : null
              }
              activeIndex={activeIndex}
              onHoverIndex={setHoverIndex}
            />

            {isPodOrNode && diskMode === "fs" && isMultiPctMode && (
              <MetricChartCard
                title="Filesystem"
                titleExtra={volumeSelectorNode}
                primaryValue={multiFsValueText}
                primaryLevel={multiFsLevel}
                subText={multiFsSubText}
                legend={multiFsLegend}
                emptyMessage={kubeletUnavailableMsg}
                points={points}
                series={multiFsSeries}
                ticks={multiFsTicks}
                formatTick={(v) => `${Number(v.toFixed(0))}%`}
                referenceLine={
                  multiFsTicks[multiFsTicks.length - 1] >= 85
                    ? { value: 85, label: "85% Pressure", level: multiFsLevel }
                    : null
                }
                activeIndex={activeIndex}
                onHoverIndex={setHoverIndex}
              />
            )}

            {isPodOrNode && diskMode === "fs" && !isMultiPctMode && (
              <MetricChartCard
                title="Filesystem"
                titleExtra={volumeSelectorNode}
                primaryValue={fsValueText}
                primaryLevel={fsLevel}
                subText={fsSubText}
                emptyMessage={kubeletUnavailableMsg}
                points={points}
                series={[{ id: "fs", values: fsSingleValues, tone: fsTone, fill: true }]}
                ticks={fsTicks}
                formatTick={formatBinaryBytes}
                referenceLine={
                  fsCapBytes && fsCapBytes > 0
                    ? { value: fsCapBytes, label: kind === "Node" ? "Capacity" : "Limit", level: fsLevel }
                    : null
                }
                activeIndex={activeIndex}
                onHoverIndex={setHoverIndex}
              />
            )}

            {isPodOrNode && diskMode === "io" && (
              <MetricChartCard
                title="Disk I/O"
                primaryValue={diskIoValueText}
                subText={diskIoSubText}
                legend={[
                  { label: "Read", tone: "primary" },
                  { label: "Write", tone: "secondary", dashed: true },
                ]}
                emptyMessage={kubeletUnavailableMsg}
                points={points}
                series={[
                  { id: "disk-read", values: diskReadValues, tone: "primary", fill: true },
                  { id: "disk-write", values: diskWriteValues, tone: "secondary", dashed: true },
                ]}
                ticks={diskIoTicks}
                formatTick={(v) => (ioMode === "rate" ? formatThroughputRate(v) : formatDecimalBytes(v))}
                activeIndex={activeIndex}
                onHoverIndex={setHoverIndex}
              />
            )}

            {isPodOrNode && (
              <MetricChartCard
                title="Network I/O"
                primaryValue={netValueText}
                subText={netSubText}
                legend={[
                  { label: "Received", tone: "primary" },
                  { label: "Sent", tone: "secondary", dashed: true },
                ]}
                emptyMessage={kubeletUnavailableMsg}
                points={points}
                series={[
                  { id: "net-rx", values: netRxValues, tone: "primary", fill: true },
                  { id: "net-tx", values: netTxValues, tone: "secondary", dashed: true },
                ]}
                ticks={netTicks}
                formatTick={(v) => (ioMode === "rate" ? formatThroughputRate(v) : formatDecimalBytes(v))}
                activeIndex={activeIndex}
                onHoverIndex={setHoverIndex}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
