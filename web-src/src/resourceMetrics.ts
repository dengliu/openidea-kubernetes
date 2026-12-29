/**
 * Bounded rolling history buffer, kubelet-cadence-aware throughput rate derivation,
 * nice axis ticks, resource limit extraction, and segmented SVG path geometry
 * for Kubernetes Explorer Details Drawer Resource Usage charts.
 */
import type { ResourceMetricsSample } from "./types";
import { cpuUnitsToNumber, unitsToBytes } from "./ResourceDetails";

export type MetricsTimeWindow = "1m" | "5m" | "15m";
export type IoChartMode = "rate" | "total";
export type DiskCardMode = "fs" | "io";
export type MemoryScaleMode = "auto" | "limit";
export type PressureLevel = "normal" | "warn" | "danger";

export const METRICS_WINDOW_MS: Record<MetricsTimeWindow, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
};

/** 16+ minutes at 5s poll cadence. */
export const MAX_RESOURCE_METRICS_SAMPLES = 200;
/** Cap retained histories across inspected resources so memory stays bounded. */
export const MAX_TRACKED_METRICS_SCOPES = 12;
/** Break plotted lines across pause / background gaps longer than 35 seconds. */
export const MAX_CONTINUOUS_GAP_MS = 35_000;
/** Active drawer polling cadence (balances responsiveness with kubelet's ~10s housekeeping). */
export const DRAWER_METRICS_POLL_MS = 5_000;

export interface DerivedResourcePoint {
  sample: ResourceMetricsSample;
  diskReadRate: number | null;
  diskWriteRate: number | null;
  netRxRate: number | null;
  netTxRate: number | null;
  gapBefore: boolean;
}

export interface ResourceHistoryState {
  byScope: Record<string, ResourceMetricsSample[]>;
  order: string[];
  uidByScope?: Record<string, string>;
}

export function resourceMetricsScope(
  context: string,
  kind: string,
  namespace: string,
  name: string,
): string {
  return `${context}\0${kind}\0${namespace}\0${name}`;
}

/**
 * Reconciles the observed Kubernetes `metadata.uid` for a metrics scope.
 * When a resource (e.g. a StatefulSet Pod) is deleted and recreated with the same name,
 * its UID changes and any buffered samples from the previous incarnation are cleared.
 */
export function reconcileResourceMetricsUid(
  state: ResourceHistoryState,
  scope: string,
  uid: string,
): ResourceHistoryState {
  const cleanUid = uid.trim();
  if (!scope || !cleanUid) return state;
  const prevUid = state.uidByScope?.[scope];
  if (prevUid === cleanUid) return state;
  const nextUidByScope = { ...(state.uidByScope ?? {}), [scope]: cleanUid };
  if (prevUid && prevUid !== cleanUid) {
    const nextByScope = { ...state.byScope };
    delete nextByScope[scope];
    return {
      byScope: nextByScope,
      order: state.order.filter((k) => k !== scope),
      uidByScope: nextUidByScope,
    };
  }
  const existing = state.byScope[scope];
  if (existing && existing.some((s) => Boolean(s.pod_uid) && s.pod_uid !== cleanUid)) {
    const filtered = existing.filter((s) => !s.pod_uid || s.pod_uid === cleanUid);
    const nextByScope = { ...state.byScope };
    if (filtered.length > 0) {
      nextByScope[scope] = filtered;
      return { byScope: nextByScope, order: state.order, uidByScope: nextUidByScope };
    }
    delete nextByScope[scope];
    return {
      byScope: nextByScope,
      order: state.order.filter((k) => k !== scope),
      uidByScope: nextUidByScope,
    };
  }
  return {
    byScope: state.byScope,
    order: state.order,
    uidByScope: nextUidByScope,
  };
}

export function pushResourceMetricsSample(
  state: ResourceHistoryState,
  scope: string,
  sample: ResourceMetricsSample,
  expectedUid?: string,
): ResourceHistoryState {
  const wantUid = expectedUid?.trim() || "";
  const sampleUid = sample.pod_uid?.trim() || "";
  if (wantUid && sampleUid && sampleUid !== wantUid) {
    return state;
  }
  const prevUid = state.uidByScope?.[scope] || "";
  const activeUid = wantUid || sampleUid || prevUid;
  const uidChanged = Boolean(prevUid && activeUid && prevUid !== activeUid);
  const existing = uidChanged ? [] : (state.byScope[scope] ?? []);
  const last = existing.length > 0 ? existing[existing.length - 1] : null;
  if (last && sample.timestamp_ms <= last.timestamp_ms) {
    return state;
  }
  const nextSamples =
    existing.length >= MAX_RESOURCE_METRICS_SAMPLES
      ? [...existing.slice(existing.length - MAX_RESOURCE_METRICS_SAMPLES + 1), sample]
      : [...existing, sample];
  const nextOrder = [...state.order.filter((k) => k !== scope), scope];
  const nextByScope: Record<string, ResourceMetricsSample[]> = {
    ...state.byScope,
    [scope]: nextSamples,
  };
  const nextUidByScope: Record<string, string> = { ...(state.uidByScope ?? {}) };
  if (activeUid) {
    nextUidByScope[scope] = activeUid;
  }
  while (nextOrder.length > MAX_TRACKED_METRICS_SCOPES) {
    const evicted = nextOrder.shift();
    if (evicted && evicted !== scope) {
      delete nextByScope[evicted];
      delete nextUidByScope[evicted];
    }
  }
  return { byScope: nextByScope, order: nextOrder, uidByScope: nextUidByScope };
}

export function clearResourceMetricsScope(
  state: ResourceHistoryState,
  scope: string,
): ResourceHistoryState {
  if (!(scope in state.byScope)) return state;
  const nextByScope = { ...state.byScope };
  delete nextByScope[scope];
  return {
    byScope: nextByScope,
    order: state.order.filter((k) => k !== scope),
    uidByScope: state.uidByScope,
  };
}

// ---------------------------------------------------------------------------
// Formatters (aligned with OpenIDEA Docker ContainerStatsCharts)

export function formatBinaryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  if (idx === 0) return `${Math.round(val)} B`;
  const digits = val >= 100 ? 1 : val >= 10 ? 1 : 2;
  const formatted = digits > 0 ? val.toFixed(digits).replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1") : val.toFixed(0);
  return `${formatted} ${units[idx]}`;
}

export function formatDecimalBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "kB", "MB", "GB", "TB", "PB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1000 && idx < units.length - 1) {
    val /= 1000;
    idx++;
  }
  if (idx === 0) return `${Math.round(val)} B`;
  const digits = val >= 100 ? 0 : val >= 10 ? 1 : 2;
  const formatted = digits > 0 ? val.toFixed(digits).replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1") : val.toFixed(0);
  return `${formatted} ${units[idx]}`;
}

export function formatThroughputRate(bytesPerSec: number | null): string {
  if (bytesPerSec === null || !Number.isFinite(bytesPerSec) || bytesPerSec < 0) return "—";
  if (bytesPerSec < 1) return "0 B/s";
  return `${formatDecimalBytes(bytesPerSec)}/s`;
}

export function formatCpuCores(cores: number | null): string {
  if (cores === null || !Number.isFinite(cores) || cores < 0) return "—";
  if (cores === 0) return "0m";
  if (cores < 1) {
    const m = cores * 1000;
    return m >= 10 ? `${Math.round(m)}m` : `${Number(m.toFixed(1))}m`;
  }
  if (cores >= 100) return `${cores.toFixed(0)} cores`;
  if (cores >= 10) return `${cores.toFixed(1)} cores`;
  return `${cores.toFixed(2)} cores`;
}

export function formatCpuAxisTick(cores: number): string {
  if (!Number.isFinite(cores) || cores <= 0) return "0";
  if (cores < 1) return `${Math.round(cores * 1000)}m`;
  return `${Number(cores.toFixed(2))}`;
}

export function formatPercentCompact(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) return "0.0%";
  if (percent >= 100) return `${percent.toFixed(0)}%`;
  if (percent >= 10) return `${percent.toFixed(1)}%`;
  return `${percent.toFixed(2)}%`;
}

const localClockFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

export function formatLocalClock(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  return localClockFormatter.format(new Date(timestampMs));
}

// ---------------------------------------------------------------------------
// Resource limit & selector extraction from drawerJson

export interface ExtractedResourceLimits {
  cpuLimitCores: number | null;
  cpuRequestCores: number | null;
  cpuLimitLabel: string | null;
  memLimitBytes: number | null;
  memRequestBytes: number | null;
  memLimitLabel: string | null;
  fsLimitBytes: number | null;
  fsLimitLabel: string | null;
}

export function extractResourceLimits(
  kind: string,
  drawerJson: any | null,
  activePodCount?: number | null,
): ExtractedResourceLimits {
  const empty: ExtractedResourceLimits = {
    cpuLimitCores: null,
    cpuRequestCores: null,
    cpuLimitLabel: null,
    memLimitBytes: null,
    memRequestBytes: null,
    memLimitLabel: null,
    fsLimitBytes: null,
    fsLimitLabel: null,
  };
  if (!drawerJson) return empty;

  if (kind === "Node") {
    const alloc = drawerJson?.status?.allocatable || drawerJson?.status?.capacity || {};
    const cap = drawerJson?.status?.capacity || alloc;
    const cpu = cpuUnitsToNumber(alloc.cpu);
    const mem = unitsToBytes(alloc.memory);
    const fs = unitsToBytes(cap["ephemeral-storage"] || alloc["ephemeral-storage"]);
    return {
      cpuLimitCores: cpu > 0 ? cpu : null,
      cpuRequestCores: null,
      cpuLimitLabel: cpu > 0 ? "Allocatable" : null,
      memLimitBytes: mem > 0 ? mem : null,
      memRequestBytes: null,
      memLimitLabel: mem > 0 ? "Allocatable" : null,
      fsLimitBytes: fs > 0 ? fs : null,
      fsLimitLabel: fs > 0 ? "Capacity" : null,
    };
  }

  const containers: any[] =
    kind === "Pod"
      ? Array.isArray(drawerJson?.spec?.containers)
        ? drawerJson.spec.containers
        : []
      : Array.isArray(drawerJson?.spec?.template?.spec?.containers)
        ? drawerJson.spec.template.spec.containers
        : [];
  if (containers.length === 0) return empty;

  let cpuLim = 0;
  let cpuReq = 0;
  let memLim = 0;
  let memReq = 0;
  let fsLim = 0;
  let allHaveCpuLim = true;
  let allHaveMemLim = true;
  for (const c of containers) {
    const cl = cpuUnitsToNumber(c?.resources?.limits?.cpu);
    const cr = cpuUnitsToNumber(c?.resources?.requests?.cpu);
    const ml = unitsToBytes(c?.resources?.limits?.memory);
    const mr = unitsToBytes(c?.resources?.requests?.memory);
    const fl = unitsToBytes(c?.resources?.limits?.["ephemeral-storage"]);
    if (cl > 0) cpuLim += cl;
    else allHaveCpuLim = false;
    if (cr > 0) cpuReq += cr;
    if (ml > 0) memLim += ml;
    else allHaveMemLim = false;
    if (mr > 0) memReq += mr;
    if (fl > 0) fsLim += fl;
  }

  const scale = kind === "Pod" ? 1 : Math.max(1, activePodCount || drawerJson?.status?.readyReplicas || drawerJson?.spec?.replicas || 1);
  const effCpuLim = allHaveCpuLim && cpuLim > 0 ? cpuLim * scale : null;
  const effCpuReq = cpuReq > 0 ? cpuReq * scale : null;
  const effMemLim = allHaveMemLim && memLim > 0 ? memLim * scale : null;
  const effMemReq = memReq > 0 ? memReq * scale : null;
  const effFsLim = kind === "Pod" && fsLim > 0 ? fsLim : null;

  return {
    cpuLimitCores: effCpuLim,
    cpuRequestCores: effCpuReq,
    cpuLimitLabel: effCpuLim ? "Limit" : effCpuReq ? "Request" : null,
    memLimitBytes: effMemLim,
    memRequestBytes: effMemReq,
    memLimitLabel: effMemLim ? "Limit" : effMemReq ? "Request" : null,
    fsLimitBytes: effFsLim,
    fsLimitLabel: effFsLim ? "Limit" : null,
  };
}

export function extractWorkloadLabelSelector(drawerJson: any | null): string {
  const matchLabels = drawerJson?.spec?.selector?.matchLabels;
  if (!matchLabels || typeof matchLabels !== "object") return "";
  return Object.entries(matchLabels)
    .filter(([, v]) => typeof v === "string" && v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
}

export interface ChartVolumeEntry {
  id: string;
  label: string;
  usedBytes: number;
  capacityBytes: number | null;
  pct: number | null;
}

const POD_NOISE_VOLUME_KINDS = new Set([
  "configMap",
  "secret",
  "projected",
  "downwardAPI",
  "serviceAccountToken",
]);

/**
 * Extracts storage-bearing volumes for the Filesystem chart card from one sample:
 * - Node: all real block volumes (`/dev/root`, `/dev/md0`, `/dev/sda1`, ...), sorted hottest-first.
 * - Pod: `ephemeral-storage` plus writable/storage-bearing Pod volumes (PVCs, `emptyDir`, `csi`,
 *   `hostPath`, etc.), filtering out tiny read-only configMap/secret/projected mounts.
 */
export function extractChartableVolumes(
  kind: string,
  sample: ResourceMetricsSample | null | undefined,
  drawerJson: any | null,
  ephemeralLimitBytes?: number | null,
): ChartVolumeEntry[] {
  if (!sample) return [];
  if (kind === "Node") {
    if (sample.disk_volumes && sample.disk_volumes.length > 0) {
      return sample.disk_volumes
        .filter((v) => v.capacity_bytes > 0)
        .map((v) => ({
          id: v.name,
          label: v.name,
          usedBytes: v.used_bytes,
          capacityBytes: v.capacity_bytes,
          pct: v.capacity_bytes > 0 ? Math.min(100, Math.max(0, (v.used_bytes / v.capacity_bytes) * 100)) : null,
        }));
    }
    if (typeof sample.fs_used_bytes === "number") {
      const cap =
        typeof sample.fs_capacity_bytes === "number" && sample.fs_capacity_bytes > 0
          ? sample.fs_capacity_bytes
          : null;
      const name = sample.fs_label || "nodefs";
      return [
        {
          id: name,
          label: name,
          usedBytes: sample.fs_used_bytes,
          capacityBytes: cap,
          pct: cap ? Math.min(100, Math.max(0, (sample.fs_used_bytes / cap) * 100)) : null,
        },
      ];
    }
    return [];
  }

  if (kind === "Pod") {
    const out: ChartVolumeEntry[] = [];
    const seen = new Set<string>();
    if (typeof sample.fs_used_bytes === "number") {
      const cap =
        ephemeralLimitBytes && ephemeralLimitBytes > 0
          ? ephemeralLimitBytes
          : typeof sample.fs_capacity_bytes === "number" && sample.fs_capacity_bytes > 0
            ? sample.fs_capacity_bytes
            : null;
      out.push({
        id: "ephemeral-storage",
        label: "ephemeral-storage",
        usedBytes: sample.fs_used_bytes,
        capacityBytes: cap,
        pct: cap ? Math.min(100, Math.max(0, (sample.fs_used_bytes / cap) * 100)) : null,
      });
      seen.add("ephemeral-storage");
    }

    const specKindByName = new Map<string, string>();
    const specVolumes: any[] = Array.isArray(drawerJson?.spec?.volumes) ? drawerJson.spec.volumes : [];
    for (const sv of specVolumes) {
      if (sv && typeof sv.name === "string") {
        const k = Object.keys(sv).find((key) => key !== "name") || "emptyDir";
        specKindByName.set(sv.name, k);
      }
    }

    const vols = sample.volumes || [];
    for (const v of vols) {
      if (!v || !v.name || seen.has(v.name)) continue;
      const specKind = specKindByName.get(v.name);
      const isPvc = Boolean(v.pvc_name) || specKind === "persistentVolumeClaim";
      if (!isPvc && specKind && POD_NOISE_VOLUME_KINDS.has(specKind)) {
        continue;
      }
      if (!isPvc && !specKind && v.name.startsWith("kube-api-access-")) {
        continue;
      }
      // Keep PVCs always, and keep emptyDir/csi/hostPath mounts when they have capacity or usage.
      if (!isPvc && v.used_bytes === 0 && v.capacity_bytes === 0) continue;
      const cap = v.capacity_bytes > 0 ? v.capacity_bytes : null;
      const label = v.pvc_name ? `${v.name} (PVC)` : v.name;
      out.push({
        id: v.name,
        label,
        usedBytes: v.used_bytes,
        capacityBytes: cap,
        pct: cap ? Math.min(100, Math.max(0, (v.used_bytes / cap) * 100)) : null,
      });
      seen.add(v.name);
    }

    // Sort hottest-first by % utilization (then used bytes descending), keeping ephemeral-storage stable on ties
    out.sort((a, b) => {
      const pa = a.pct ?? -1;
      const pb = b.pct ?? -1;
      if (pb !== pa) return pb - pa;
      if (b.usedBytes !== a.usedBytes) return b.usedBytes - a.usedBytes;
      return a.id.localeCompare(b.id);
    });
    return out;
  }

  return [];
}

// ---------------------------------------------------------------------------
// Kubelet-cadence-aware rate derivation, summary, ticks & SVG path geometry

/**
 * Slices `samples` to `windowMs` (anchored to the latest recorded sample) and computes
 * Network and Disk I/O rates in bytes/sec. Because kubelet refreshes `stats/summary`
 * counters every ~10–15s while the drawer polls every 5s, consecutive polls seeing an
 * unchanged kubelet counter timestamp carry forward the last valid rate instead of
 * dropping to `0 B/s`.
 */
export function deriveResourceSeries(
  samples: readonly ResourceMetricsSample[],
  windowMs: number,
): { points: DerivedResourcePoint[]; windowStartMs: number; windowEndMs: number } {
  if (samples.length === 0) {
    return { points: [], windowStartMs: 0, windowEndMs: 0 };
  }
  const windowEndMs = samples[samples.length - 1].timestamp_ms;
  const windowStartMs = windowEndMs - windowMs;
  let firstVisible = samples.findIndex((s) => s.timestamp_ms >= windowStartMs);
  if (firstVisible < 0) firstVisible = samples.length - 1;

  // Walk from index 0 (ring buffer is capped at 200) so carried-forward rates across
  // unchanged kubelet timestamps stay exact at the left edge of the selected window.
  let prevNet: { ts: number; rx: number; tx: number } | null = null;
  let lastNetRate: { rx: number | null; tx: number | null } = { rx: null, tx: null };
  let prevDisk: { ts: number; read: number; write: number } | null = null;
  let lastDiskRate: { read: number | null; write: number | null } = { read: null, write: null };

  const points: DerivedResourcePoint[] = [];
  for (let i = 0; i < samples.length; i++) {
    const curr = samples[i];
    const prev = i > 0 ? samples[i - 1] : null;
    const pollDtMs = prev ? curr.timestamp_ms - prev.timestamp_ms : 0;
    const gapBefore = prev !== null && (pollDtMs <= 0 || pollDtMs > MAX_CONTINUOUS_GAP_MS);
    if (gapBefore) {
      prevNet = null;
      lastNetRate = { rx: null, tx: null };
      prevDisk = null;
      lastDiskRate = { read: null, write: null };
    }

    // Network rate (preferring kubelet's own counter timestamp when present)
    let netRxRate: number | null = null;
    let netTxRate: number | null = null;
    if (typeof curr.net_rx_bytes === "number" && typeof curr.net_tx_bytes === "number") {
      const counterTs =
        typeof curr.net_sample_time_ms === "number" && curr.net_sample_time_ms > 0
          ? curr.net_sample_time_ms
          : curr.timestamp_ms;
      if (!prevNet) {
        prevNet = { ts: counterTs, rx: curr.net_rx_bytes, tx: curr.net_tx_bytes };
      } else if (counterTs > prevNet.ts) {
        const dtMs = counterTs - prevNet.ts;
        const rxR = curr.net_rx_bytes >= prevNet.rx ? ((curr.net_rx_bytes - prevNet.rx) * 1000) / dtMs : null;
        const txR = curr.net_tx_bytes >= prevNet.tx ? ((curr.net_tx_bytes - prevNet.tx) * 1000) / dtMs : null;
        lastNetRate = { rx: rxR, tx: txR };
        netRxRate = rxR;
        netTxRate = txR;
        prevNet = { ts: counterTs, rx: curr.net_rx_bytes, tx: curr.net_tx_bytes };
      } else if (counterTs === prevNet.ts && curr.net_rx_bytes === prevNet.rx && curr.net_tx_bytes === prevNet.tx) {
        // Kubelet hasn't ticked its ~10-15s counter yet; hold previous throughput instead of dropping to 0 B/s.
        netRxRate = lastNetRate.rx;
        netTxRate = lastNetRate.tx;
      } else {
        // Counter timestamp went backwards or reset; re-anchor cleanly.
        prevNet = { ts: counterTs, rx: curr.net_rx_bytes, tx: curr.net_tx_bytes };
        lastNetRate = { rx: null, tx: null };
      }
    }

    // Disk I/O rate (from cAdvisor reads/writes counters when Disk I/O mode is active)
    let diskReadRate: number | null = null;
    let diskWriteRate: number | null = null;
    if (typeof curr.disk_read_bytes === "number" && typeof curr.disk_write_bytes === "number") {
      const counterTs =
        typeof curr.disk_io_time_ms === "number" && curr.disk_io_time_ms > 0
          ? curr.disk_io_time_ms
          : curr.timestamp_ms;
      if (!prevDisk) {
        prevDisk = { ts: counterTs, read: curr.disk_read_bytes, write: curr.disk_write_bytes };
      } else if (counterTs > prevDisk.ts) {
        const dtMs = counterTs - prevDisk.ts;
        const rR =
          curr.disk_read_bytes >= prevDisk.read ? ((curr.disk_read_bytes - prevDisk.read) * 1000) / dtMs : null;
        const wR =
          curr.disk_write_bytes >= prevDisk.write ? ((curr.disk_write_bytes - prevDisk.write) * 1000) / dtMs : null;
        lastDiskRate = { read: rR, write: wR };
        diskReadRate = rR;
        diskWriteRate = wR;
        prevDisk = { ts: counterTs, read: curr.disk_read_bytes, write: curr.disk_write_bytes };
      } else if (
        counterTs === prevDisk.ts &&
        curr.disk_read_bytes === prevDisk.read &&
        curr.disk_write_bytes === prevDisk.write
      ) {
        diskReadRate = lastDiskRate.read;
        diskWriteRate = lastDiskRate.write;
      } else {
        prevDisk = { ts: counterTs, read: curr.disk_read_bytes, write: curr.disk_write_bytes };
        lastDiskRate = { read: null, write: null };
      }
    }

    if (i >= firstVisible) {
      points.push({
        sample: curr,
        diskReadRate,
        diskWriteRate,
        netRxRate,
        netTxRate,
        gapBefore: i > firstVisible && gapBefore,
      });
    }
  }

  return { points, windowStartMs, windowEndMs };
}

export interface SeriesSummary {
  current: number | null;
  peak: number | null;
  avg: number | null;
}

export function summarizeValues(values: ReadonlyArray<number | null | undefined>): SeriesSummary {
  let sum = 0;
  let count = 0;
  let peak = -Infinity;
  let current: number | null = null;
  for (const v of values) {
    if (v !== null && v !== undefined && Number.isFinite(v) && v >= 0) {
      current = v;
      sum += v;
      count += 1;
      if (v > peak) peak = v;
    }
  }
  if (count === 0) return { current: null, peak: null, avg: null };
  return { current, peak, avg: sum / count };
}

export function pressureForRatio(percent: number): PressureLevel {
  if (!Number.isFinite(percent)) return "normal";
  if (percent >= 90) return "danger";
  if (percent >= 80) return "warn";
  return "normal";
}

const DECIMAL_STEPS = [1, 2, 2.5, 5, 10];
const BINARY_STEPS = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024];

export function niceAxisTicks(maxVal: number, targetIntervals = 3, base: 10 | 1000 | 1024 = 10): number[] {
  const safeMax = Number.isFinite(maxVal) && maxVal > 0 ? maxVal : 1;
  const intervals = Math.max(1, targetIntervals);

  if (base === 1024) {
    let unitScale = 1;
    while (safeMax / unitScale >= 1024 && unitScale < 1024 ** 5) {
      unitScale *= 1024;
    }
    const rawStep = safeMax / unitScale / intervals;
    let chosen = BINARY_STEPS[BINARY_STEPS.length - 1];
    for (const s of BINARY_STEPS) {
      if (s >= rawStep) {
        chosen = s;
        break;
      }
    }
    const step = chosen * unitScale;
    const count = Math.max(1, Math.ceil(safeMax / step));
    return Array.from({ length: count + 1 }, (_, i) => i * step);
  }

  const rawStep = safeMax / intervals;
  const power = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / power;
  const factor = DECIMAL_STEPS.find((s) => s >= norm) ?? 10;
  const step = factor * power;
  const count = Math.max(1, Math.ceil(safeMax / step));
  return Array.from({ length: count + 1 }, (_, i) => Number((i * step).toPrecision(12)));
}

export interface SegmentedSeriesPaths {
  line: string;
  area: string;
  isolated: Array<{ x: number; y: number }>;
}

export function buildSegmentedPaths(
  points: ReadonlyArray<{ x: number; y: number | null; gapBefore: boolean }>,
  baselineY: number,
): SegmentedSeriesPaths {
  const fmt = (n: number) => Number(n.toFixed(1));
  const lineParts: string[] = [];
  const areaParts: string[] = [];
  const isolated: Array<{ x: number; y: number }> = [];

  let segment: Array<{ x: number; y: number }> = [];
  const flush = () => {
    if (segment.length === 1) {
      isolated.push(segment[0]);
    } else if (segment.length >= 2) {
      const segLine = segment.map((p, idx) => `${idx === 0 ? "M" : "L"}${fmt(p.x)},${fmt(p.y)}`).join(" ");
      const first = segment[0];
      const last = segment[segment.length - 1];
      lineParts.push(segLine);
      areaParts.push(`${segLine} L${fmt(last.x)},${fmt(baselineY)} L${fmt(first.x)},${fmt(baselineY)} Z`);
    }
    segment = [];
  };

  for (const pt of points) {
    if (pt.gapBefore) flush();
    if (pt.y === null || !Number.isFinite(pt.y)) {
      flush();
    } else {
      segment.push({ x: pt.x, y: pt.y });
    }
  }
  flush();

  return {
    line: lineParts.join(" "),
    area: areaParts.join(" "),
    isolated,
  };
}
