import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { autoFitColumnWidths, tableColumns } from "./columns";
import {
  applyNodeMetricsPatchesToResources,
  applyWatchDeltaToSnapshot,
  classifyIncomingNamespaceSnapshot,
  computeNamespaceScopeSignature,
  computePollDelayMs,
  computeVirtualWindow,
  computeVisibleNodeNames,
  formatCompactAge,
  formatGroundTruthSearchSummary,
  formatNamespaceButtonLabel,
  formatNodeDiskTooltip,
  formatPaginationStatus,
  getDiskSeverityColor,
  getNodeDiskSortValue,
  isPluginWindowActive,
  isResourceInNamespaceScope,
  matchesEventSearch,
  matchesResourceSearch,
  NS_OPTION_ROW_HEIGHT,
  NS_VIEWPORT_HEIGHT,
  parseNodeMetricRatio,
  pruneSnapshotToNamespaceScope,
  resolveBannerOnDetailMessage,
  resolveBannerOnDrawerClose,
  resolveBannerOnDrawerOpen,
  resolveBannerOnResourceLoaded,
  resolveBannerOnState,
  resolveNavigableTargetCategory,
  resolveSelectedNamespaces,
  shouldRunClusterGroundTruthSearch,
  shouldTriggerAutoLoadMore,
  SOFT_AUTO_LOAD_CAP,
  toggleNamespaceInSelection,
  VIRTUAL_ROW_HEIGHT,
  WorkspaceFileIcon,
} from "./App";
import {
  bytesToUnits,
  cpuUnitsToNumber,
  formatKubeMemory,
  ResourceDetails,
  resolvePodParentChain,
  toYamlLines,
  unitsToBytes,
} from "./ResourceDetails";
import { ResourceMetricsCharts } from "./ResourceMetricsCharts";
import {
  buildSegmentedPaths,
  deriveResourceSeries,
  extractChartableVolumes,
  extractResourceLimits,
  formatBinaryBytes,
  formatDecimalBytes,
  formatThroughputRate,
  MAX_TRACKED_METRICS_SCOPES,
  niceAxisTicks,
  pushResourceMetricsSample,
  reconcileResourceMetricsUid,
  resourceMetricsScope,
} from "./resourceMetrics";

describe("ResourceDetails helpers", () => {
  it("keeps identity visible and capped without shrinking the other enabled columns", () => {
    const defs = ["name", "ready", "age", "conditions"].map(id => ({
      id, label: id, defaultWidth: 100, defaultVisible: id !== "conditions",
    }));
    const saved = {
      order: ["conditions", "retired", "name", "conditions", "age"], visible: { name: false, conditions: true, age: false },
      widths: { name: 320, conditions: 180 },
    };
    const narrow = tableColumns(defs, saved, 300);
    expect(narrow.visible.map(c => c.id)).toEqual(["name", "conditions", "ready"]);
    expect(narrow.width(narrow.pinned)).toBe(100);
    expect(narrow.total).toBe(380);
    expect(tableColumns(defs, saved, 1200).width(narrow.pinned)).toBe(320);
  });

  it("auto-fits column widths to header and sampled content while keeping manual overrides", () => {
    const defs = [
      { id: "name", label: "Name", defaultWidth: 230, defaultVisible: true },
      { id: "warning", label: "⚠", defaultWidth: 38, defaultVisible: true },
      { id: "namespace", label: "Namespace", defaultWidth: 120, defaultVisible: true },
      { id: "age", label: "Age", defaultWidth: 80, defaultVisible: true },
    ];
    const rows = [
      { name: "podinfo-79b8c767b8-4cgzz", namespace: "default", age: "17d" },
      { name: "a-very-long-pod-name-that-exceeds-the-auto-fit-maximum-cap-0123456789", namespace: "default", age: "2h" },
    ];
    const measure = (s: string) => s.length * 7;
    const auto = autoFitColumnWidths(
      defs,
      rows.length,
      (colId, idx, m) => {
        if (colId === "warning") return 28;
        const val = rows[idx][colId as keyof (typeof rows)[number]] || "";
        return m(val) + 18;
      },
      measure,
    );
    expect(auto.warning).toBe(28);
    expect(auto.namespace).toBeLessThan(120);
    expect(auto.age).toBeLessThan(80);
    expect(auto.name).toBe(275); // capped at max auto-fit width

    // Manual widths take precedence over auto-fit widths
    const cols = tableColumns(defs, { widths: { age: 110 } }, 1200, auto);
    expect(cols.width(defs[3])).toBe(110);
    expect(cols.width(defs[2])).toBe(auto.namespace);
    // Empty datasets leave auto-fit empty so defaultWidth is preserved
    expect(autoFitColumnWidths(defs, 0, () => 0, measure)).toEqual({});
  });

  it("computes virtualized table window with top and bottom spacers on large row sets", () => {
    expect(computeVirtualWindow(40, 0, 600)).toEqual({
      start: 0,
      end: 40,
      topPadPx: 0,
      bottomPadPx: 0,
    });
    const win = computeVirtualWindow(10000, VIRTUAL_ROW_HEIGHT * 500, VIRTUAL_ROW_HEIGHT * 20, VIRTUAL_ROW_HEIGHT, 20);
    expect(win.start).toBe(480);
    expect(win.end).toBe(540);
    expect(win.topPadPx).toBe(480 * VIRTUAL_ROW_HEIGHT);
    expect(win.bottomPadPx).toBe((10000 - 540) * VIRTUAL_ROW_HEIGHT);

    // Virtualizes 1,007 namespaces in the Namespace Picker dropdown without truncating tail items
    const nsTailWin = computeVirtualWindow(
      1007,
      1007 * NS_OPTION_ROW_HEIGHT - NS_VIEWPORT_HEIGHT,
      NS_VIEWPORT_HEIGHT,
      NS_OPTION_ROW_HEIGHT,
      10,
      50,
    );
    expect(nsTailWin.end).toBe(1007);
    expect(nsTailWin.end - nsTailWin.start).toBeLessThanOrEqual(40);
    expect(nsTailWin.bottomPadPx).toBe(0);
  });

  it("formats server-side pagination ranges and totals across replace and append modes", () => {
    const p1 = formatPaginationStatus(
      {
        category: "Pod",
        limit: 100,
        continue_token: "tok-2",
        remaining_count: 52710,
        loaded_count: 100,
        page_index: 1,
        mode: "replace",
      },
      100,
      100,
      false,
    );
    expect(p1.subheaderText).toBe("1–100 of 52,810 items");
    expect(p1.totalPages).toBe(529);
    expect(p1.hasMore).toBe(true);

    const p3Filtered = formatPaginationStatus(
      {
        category: "Pod",
        limit: 100,
        continue_token: "tok-4",
        remaining_count: 52510,
        loaded_count: 100,
        page_index: 3,
        mode: "replace",
      },
      7,
      100,
      true,
    );
    expect(p3Filtered.subheaderText).toBe("7 matching (201–300 of 52,810)");

    const appended = formatPaginationStatus(
      {
        category: "Event",
        limit: 100,
        continue_token: "ev-tok",
        remaining_count: 133648,
        loaded_count: 300,
        page_index: 3,
        mode: "append",
      },
      300,
      300,
      false,
    );
    expect(appended.subheaderText).toBe("300 of 133,948 loaded");
    expect(appended.isAppend).toBe(true);
  });

  it("applies watch-delta upserts and deletions in place while preserving cached CPU/Memory metrics", () => {
    const base = {
      connected: true,
      current_context: "falcon-phx-ca",
      contexts: ["falcon-phx-ca"],
      cluster_catalog: [],
      current_namespace: "production",
      all_namespaces: false,
      namespaces: ["default", "production"],
      resources: [
        {
          kind: "Pod",
          name: "api-0",
          namespace: "production",
          status: "Running",
          ready: "1/1",
          age: "10m",
          detail: "",
          containers: ["web"],
          ports: [],
          data_keys: [],
          cpu: "0.250",
          memory: "512.0Mi",
          restarts: 0,
        },
        {
          kind: "Pod",
          name: "old-job-0",
          namespace: "production",
          status: "Succeeded",
          ready: "0/1",
          age: "20m",
          detail: "",
          containers: ["job"],
          ports: [],
          data_keys: [],
        },
      ],
      events: [],
      helm_releases: [],
      page_info: {
        Pod: {
          category: "Pod",
          limit: 100,
          continue_token: "",
          loaded_count: 2,
          page_index: 1,
          mode: "replace",
          resource_version: "1001",
          watch_supported: true,
        },
      },
      overview_counts: { Pod: 2 },
    };

    const next = applyWatchDeltaToSnapshot(base, {
      category: "Pod",
      upserts: [
        {
          kind: "Pod",
          name: "api-0",
          namespace: "production",
          status: "CrashLoopBackOff",
          ready: "0/1",
          age: "11m",
          detail: "",
          containers: ["web"],
          ports: [],
          data_keys: [],
          cpu: "",
          memory: "",
          restarts: 3,
        },
        {
          kind: "Pod",
          name: "api-1",
          namespace: "production",
          status: "Running",
          ready: "1/1",
          age: "2s",
          detail: "",
          containers: ["web"],
          ports: [],
          data_keys: [],
          restarts: 0,
        },
      ],
      deleted: [{ kind: "Pod", namespace: "production", name: "old-job-0" }],
    });

    expect(next.resources.map((r) => r.name)).toEqual(["api-0", "api-1"]);
    expect(next.resources[0].status).toBe("CrashLoopBackOff");
    expect(next.resources[0].restarts).toBe(3);
    expect(next.resources[0].cpu).toBe("0.250");
    expect(next.resources[0].memory).toBe("512.0Mi");
    expect(next.overview_counts?.Pod).toBe(2);
    expect(next.page_info?.Pod.loaded_count).toBe(2);
  });

  it("preserves server-side table multi-unit duration strings in formatCompactAge", () => {
    expect(formatCompactAge("6d22h")).toBe("6d22h");
    expect(formatCompactAge("3d5h10m")).toBe("3d5h10m");
    expect(formatCompactAge("45s")).toBe("45s");
  });

  it("toggles multiple namespaces cleanly and formats button labels", () => {
    expect(
      resolveSelectedNamespaces({
        all_namespaces: false,
        selected_namespaces: ["dayan", "dengliu"],
        current_namespace: "dayan",
      }),
    ).toEqual(["dayan", "dengliu"]);

    // Starting from All Namespaces, clicking `dayan` selects `["dayan"]`
    const s1 = toggleNamespaceInSelection([], true, "dayan");
    expect(s1).toEqual({ allNamespaces: false, selectedNamespaces: ["dayan"] });

    // Clicking `dengliu` and `default` builds a sorted multi-namespace selection
    const s2 = toggleNamespaceInSelection(s1.selectedNamespaces, s1.allNamespaces, "dengliu");
    expect(s2).toEqual({ allNamespaces: false, selectedNamespaces: ["dayan", "dengliu"] });
    expect(formatNamespaceButtonLabel(false, s2.selectedNamespaces).label).toBe("Namespaces: dayan, dengliu");

    const s3 = toggleNamespaceInSelection(s2.selectedNamespaces, s2.allNamespaces, "default");
    expect(s3).toEqual({ allNamespaces: false, selectedNamespaces: ["dayan", "default", "dengliu"] });
    expect(formatNamespaceButtonLabel(false, s3.selectedNamespaces)).toEqual({
      label: "Namespaces: dayan, default +1",
      tooltip: "Namespaces (3): dayan, default, dengliu",
    });

    // Unchecking all remaining namespaces smoothly falls back to All Namespaces
    const s4 = toggleNamespaceInSelection(["dayan"], false, "dayan");
    expect(s4).toEqual({ allNamespaces: true, selectedNamespaces: [] });
    expect(formatNamespaceButtonLabel(true, []).label).toBe("Namespace: All Namespaces");
  });

  it("triggers predictive auto-load near scroll bottom while guarding in-flight, soft cap, and short search viewports", () => {
    // Far from bottom -> false
    expect(
      shouldTriggerAutoLoadMore({
        hasMore: true,
        isLoading: false,
        hasSearch: false,
        rawLoadedCount: 200,
        scrollTop: 800,
        viewportHeight: 700,
        scrollHeight: 7400,
      }),
    ).toBe(false);

    // Within predictive prefetch zone (~15 rows from bottom) -> true
    expect(
      shouldTriggerAutoLoadMore({
        hasMore: true,
        isLoading: false,
        hasSearch: false,
        rawLoadedCount: 200,
        scrollTop: 6300,
        viewportHeight: 700,
        scrollHeight: 7400,
      }),
    ).toBe(true);

    // Already loading or hit soft memory cap (3,000 rows) -> false
    expect(
      shouldTriggerAutoLoadMore({
        hasMore: true,
        isLoading: true,
        hasSearch: false,
        rawLoadedCount: 200,
        scrollTop: 6300,
        viewportHeight: 700,
        scrollHeight: 7400,
      }),
    ).toBe(false);
    expect(
      shouldTriggerAutoLoadMore({
        hasMore: true,
        isLoading: false,
        hasSearch: false,
        rawLoadedCount: SOFT_AUTO_LOAD_CAP,
        scrollTop: 99000,
        viewportHeight: 700,
        scrollHeight: 100000,
      }),
    ).toBe(false);

    // Active search query that shrank filtered rows below viewport height -> false (prevents runaway auto-scan loop)
    expect(
      shouldTriggerAutoLoadMore({
        hasMore: true,
        isLoading: false,
        hasSearch: true,
        rawLoadedCount: 200,
        scrollTop: 0,
        viewportHeight: 700,
        scrollHeight: 120,
      }),
    ).toBe(false);
  });

  it("adapts background poll interval to cluster latency and resource count", () => {
    expect(computePollDelayMs(150, 40)).toBe(5000);
    expect(computePollDelayMs(950, 40)).toBe(10000);
    expect(computePollDelayMs(120, 600)).toBe(10000);
    expect(computePollDelayMs(2400, 100)).toBe(15000);
    expect(computePollDelayMs(200, 2000)).toBe(15000);
  });
  it("converts Kubernetes binary and decimal memory units to bytes and GiB/MiB", () => {
    expect(unitsToBytes("1024Ki")).toBe(1024 * 1024);
    expect(unitsToBytes("2Gi")).toBe(2 * 1024 ** 3);
    expect(bytesToUnits(unitsToBytes("65855956Ki"))).toBe("62.8GiB");
    expect(formatKubeMemory("512Mi").display).toBe("512.0MiB");
  });

  it("parses CPU cores from millicores, nanocores, and whole cores", () => {
    expect(cpuUnitsToNumber("250m")).toBeCloseTo(0.25);
    expect(cpuUnitsToNumber("500000000n")).toBeCloseTo(0.5);
    expect(cpuUnitsToNumber("4")).toBe(4);
  });

  it("formats nested Kubernetes objects into 2-space indented YAML lines", () => {
    const affinity = {
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: [
            {
              matchExpressions: [
                {
                  key: "kubernetes.io/os",
                  operator: "In",
                  values: ["linux"],
                },
              ],
            },
          ],
        },
      },
    };
    const lines = toYamlLines(affinity);
    expect(lines).toEqual([
      "nodeAffinity:",
      "  requiredDuringSchedulingIgnoredDuringExecution:",
      "    nodeSelectorTerms:",
      "    - matchExpressions:",
      "      - key: kubernetes.io/os",
      "        operator: In",
      "        values:",
      "        - linux",
    ]);
  });

  it("triggers cluster ground-truth search only when a paged category is partially loaded", () => {
    const partialPods = {
      category: "Pod",
      limit: 200,
      continue_token: "p2-tok",
      remaining_count: 45958,
      loaded_count: 200,
      page_index: 1,
      mode: "replace" as const,
    };
    const fullyLoadedPods = {
      ...partialPods,
      continue_token: "",
      remaining_count: 0,
      loaded_count: 320,
    };

    expect(shouldRunClusterGroundTruthSearch("Pod", "brix", partialPods)).toBe(true);
    expect(shouldRunClusterGroundTruthSearch("Event", "BackOff", { ...partialPods, category: "Event" })).toBe(true);
    expect(shouldRunClusterGroundTruthSearch("CR:workloads.kueue.x-k8s.io", "gpu", partialPods)).toBe(true);
    expect(shouldRunClusterGroundTruthSearch("Pod", "   ", partialPods)).toBe(false);
    expect(shouldRunClusterGroundTruthSearch("Pod", "brix", fullyLoadedPods)).toBe(false);
    expect(shouldRunClusterGroundTruthSearch("Workspace", "brix", partialPods)).toBe(false);
    expect(shouldRunClusterGroundTruthSearch("HelmRelease", "brix", partialPods)).toBe(false);
  });

  it("matches multi-token, namespace/name, and structured queries consistently with backend search", () => {
    const pod = {
      kind: "Pod",
      name: "brix-runner-7f8b9",
      namespace: "dayan",
      status: "CrashLoopBackOff",
      ready: "0/1",
      age: "12m",
      detail: "restarts: 4 • 10.244.99.42 on aks-gpu-77",
      containers: ["brix"],
      ports: [],
      data_keys: [],
      pod_ip: "10.244.99.42",
      node_name: "aks-gpu-77",
    };
    const knownNs = new Set(["dayan", "adx-mon", "kube-system"]);
    expect(matchesResourceSearch(pod, "dayan/brix", knownNs)).toBe(true);
    expect(matchesResourceSearch(pod, "adx-mon/brix", knownNs)).toBe(false);
    expect(matchesResourceSearch(pod, "dayan crashloop", knownNs)).toBe(true);
    expect(matchesResourceSearch(pod, "node:gpu-77 status:crashloop ip:10.244.99", knownNs)).toBe(true);
    expect(matchesResourceSearch(pod, "node:cpu-01", knownNs)).toBe(false);

    const ev = {
      kind: "Pod",
      object: "brix-runner-7f8b9",
      namespace: "dayan",
      reason: "BackOff",
      message: "Back-off restarting failed container brix",
      event_type: "Warning",
      count: 3,
      last_seen: "12s",
    };
    expect(matchesEventSearch(ev, "ns:dayan restarting failed")).toBe(true);
    expect(matchesEventSearch(ev, "status:warning brix")).toBe(true);
    expect(matchesEventSearch(ev, "ns:kube-system brix")).toBe(false);
  });

  it("formats ground-truth search subheader summaries for loading, exact, and truncated results", () => {
    expect(
      formatGroundTruthSearchSummary(
        { loading: true, totalMatches: 0, scannedTotal: 0, truncated: false, error: null },
        0,
        46158,
      ),
    ).toBe("Searching 46,158 items…");
    expect(
      formatGroundTruthSearchSummary(
        { loading: false, totalMatches: 14, scannedTotal: 46158, truncated: false, error: null },
        14,
        46158,
      ),
    ).toBe("14 matches across 46,158 items");
    expect(
      formatGroundTruthSearchSummary(
        { loading: false, totalMatches: 1, scannedTotal: 46158, truncated: false, error: null },
        1,
        46158,
      ),
    ).toBe("1 match across 46,158 items");
    expect(
      formatGroundTruthSearchSummary(
        { loading: false, totalMatches: 1840, scannedTotal: 46158, truncated: true, error: null },
        500,
        46158,
      ),
    ).toBe("First 500 of 1,840 matches across 46,158 items");
  });

  it("prunes out-of-scope namespaces immediately and rejects stale in-flight poll snapshots", () => {
    const baseSnap = {
      connected: true,
      current_context: "falcon-phx-ca",
      contexts: ["falcon-phx-ca"],
      cluster_catalog: [],
      current_namespace: "default",
      all_namespaces: true,
      selected_namespaces: ["default"],
      namespaces: ["default", "kube-system"],
      resources: [
        {
          kind: "Pod",
          name: "abhaldar-fc-sydney",
          namespace: "abhaldar",
          status: "Failed",
          ready: "0/4",
          age: "3d",
          detail: "",
          containers: [],
          ports: [],
          data_keys: [],
        },
        {
          kind: "Pod",
          name: "brix-git",
          namespace: "dengliu",
          status: "Running",
          ready: "1/1",
          age: "5d",
          detail: "",
          containers: [],
          ports: [],
          data_keys: [],
        },
        {
          kind: "CustomResourceDefinition",
          name: "pools.falcon.io",
          namespace: "",
          status: "Namespaced",
          ready: "falcon.io",
          age: "90d",
          detail: "",
          containers: [],
          ports: [],
          data_keys: [],
        },
      ],
      events: [
        {
          kind: "Pod",
          object: "abhaldar-fc-sydney",
          namespace: "abhaldar",
          reason: "BackOff",
          message: "failed",
          event_type: "Warning",
          count: 1,
          last_seen: "1m",
        },
        {
          kind: "Pod",
          object: "brix-git",
          namespace: "dengliu",
          reason: "Started",
          message: "ok",
          event_type: "Normal",
          count: 1,
          last_seen: "2m",
        },
      ],
      helm_releases: [
        {
          name: "other-rel",
          namespace: "abhaldar",
          revision: "1",
          status: "deployed",
          chart: "app-1.0",
          app_version: "1.0",
          updated: "1d",
        },
      ],
      overview_counts: { Namespace: 952, Pod: 50000 },
    };

    // 1. Optimistic switch to `dengliu` removes `abhaldar` rows immediately while preserving CRDs and discovered namespace names
    const pruned = pruneSnapshotToNamespaceScope(baseSnap, {
      allNamespaces: false,
      selectedNamespaces: ["dengliu"],
    });
    expect(pruned.all_namespaces).toBe(false);
    expect(pruned.selected_namespaces).toEqual(["dengliu"]);
    expect(pruned.current_namespace).toEqual("dengliu");
    expect(pruned.resources.map((r) => `${r.kind}:${r.namespace}/${r.name}`)).toEqual([
      "Pod:dengliu/brix-git",
      "CustomResourceDefinition:/pools.falcon.io",
    ]);
    expect(pruned.events.map((e) => e.namespace)).toEqual(["dengliu"]);
    expect(pruned.helm_releases).toEqual([]);
    expect(pruned.namespaces).toContain("abhaldar");
    expect(pruned.namespaces).toContain("dengliu");
    expect(pruned.overview_counts).toEqual({ Namespace: 952 });

    // 2. Scope check helper filters namespaced kinds strictly while keeping cluster-scoped kinds
    const dengSet = new Set(["dengliu"]);
    expect(isResourceInNamespaceScope({ kind: "Pod", namespace: "abhaldar" }, false, dengSet)).toBe(false);
    expect(isResourceInNamespaceScope({ kind: "Pod", namespace: "dengliu" }, false, dengSet)).toBe(true);
    expect(isResourceInNamespaceScope({ kind: "Node", namespace: "" }, false, dengSet)).toBe(true);
    expect(isResourceInNamespaceScope({ kind: "CR:clusterpolicies.kyverno.io", namespace: "" }, false, dengSet)).toBe(
      true,
    );
    expect(isResourceInNamespaceScope({ kind: "CR:pools.falcon.io", namespace: "abhaldar" }, false, dengSet)).toBe(
      false,
    );

    // 3. Stale `All Namespaces` background poll arriving while `dengliu` switch is in flight is classified as `"stale"`
    const guard = {
      context: "falcon-phx-ca",
      signature: computeNamespaceScopeSignature(false, ["dengliu"]),
      sentAt: 1000,
    };
    expect(classifyIncomingNamespaceSnapshot(baseSnap, true, guard, false, 1500)).toBe("stale");
    expect(classifyIncomingNamespaceSnapshot(pruned, false, guard, false, 1800)).toBe("accept_and_clear_guard");

    // 4. Watch deltas from another namespace are ignored when scoped to `dengliu`
    const afterStaleWatch = applyWatchDeltaToSnapshot(pruned, {
      category: "Pod",
      upserts: [
        {
          kind: "Pod",
          name: "intruder-pod",
          namespace: "abhaldar",
          status: "Running",
          ready: "1/1",
          age: "1s",
          detail: "",
          containers: [],
          ports: [],
          data_keys: [],
        },
      ],
    });
    expect(afterStaleWatch.resources.some((r) => r.namespace === "abhaldar")).toBe(false);
  });

  it("pauses background polling when the desktop window is unfocused or hidden", () => {
    expect(isPluginWindowActive({ visibilityState: "visible", hasFocus: () => true })).toBe(true);
    expect(isPluginWindowActive({ visibilityState: "visible", hasFocus: () => false })).toBe(false);
    expect(isPluginWindowActive({ visibilityState: "hidden", hasFocus: () => true })).toBe(false);
    expect(isPluginWindowActive(undefined)).toBe(true);
  });

  it("renders distinct accessible labels in WorkspaceFileIcon for Helm, Kustomize, and Kubernetes files", () => {
    expect(WorkspaceFileIcon({ icon: "helm-chart" }).props["aria-label"]).toBe("Helm chart");
    expect(WorkspaceFileIcon({ icon: "helm-values" }).props["aria-label"]).toBe("Helm values");
    expect(WorkspaceFileIcon({ icon: "helm-template" }).props["aria-label"]).toBe("Helm template");
    expect(WorkspaceFileIcon({ icon: "kustomize" }).props["aria-label"]).toBe("Kustomization");
    expect(WorkspaceFileIcon({ icon: "kustomize-patch" }).props["aria-label"]).toBe("Kustomize patch");
    expect(WorkspaceFileIcon({ icon: "kubernetes" }).props["aria-label"]).toBe("Kubernetes manifest");
    expect(WorkspaceFileIcon({}).props["aria-label"]).toBe("Kubernetes manifest");
  });

  it("normalizes cross-unit Node metrics, handles unloaded placeholders, and scores multi-volume disks", () => {
    // Cross-unit Gi vs Ti computes true byte percentage (~16.4%), never 320 / 1.9 = 100%
    const disk = parseNodeMetricRatio("320.0Gi/1.9Ti", "bytes");
    expect(disk).not.toBeNull();
    expect(disk!.hasUsage).toBe(true);
    expect(disk!.pct).toBeGreaterThan(15);
    expect(disk!.pct).toBeLessThan(18);

    // Unloaded `"— / <cap>"` renders an empty bar (0%) with negative sort sentinel (-1)
    const unloaded = parseNodeMetricRatio("—/13.9Ti", "bytes");
    expect(unloaded).not.toBeNull();
    expect(unloaded!.hasUsage).toBe(false);
    expect(unloaded!.pct).toBe(0);
    expect(unloaded!.usedVal).toBe(-1);
    expect(parseNodeMetricRatio("N/A", "bytes")).toBeNull();

    // Disk severity colors match kubelet DiskPressure thresholds
    expect(getDiskSeverityColor(16)).toBe("#00a7a0");
    expect(getDiskSeverityColor(80)).toBe("#e08e2b");
    expect(getDiskSeverityColor(92)).toBe("#d9534f");

    // Multi-volume tooltip & hottest-first sorting
    const gpuNode = {
      kind: "Node",
      name: "gpu-node-0",
      namespace: "",
      status: "Ready",
      ready: "v1.33.2",
      age: "4d",
      detail: "10.0.0.1",
      containers: [],
      ports: [],
      data_keys: [],
      cpu: "—/126.62",
      memory: "—/857.9Gi",
      disk: "320.0Gi/1.9Ti",
      disk_volumes: [
        { name: "/dev/root", used_bytes: 343_618_883_584, capacity_bytes: 2_129_040_162_816 },
        { name: "/dev/md0", used_bytes: 507_129_606_144, capacity_bytes: 15_236_062_969_856 },
        { name: "/dev/sda1", used_bytes: 1_519_616, capacity_bytes: 1_081_099_079_680 },
      ],
    };
    const unloadedNode = {
      ...gpuNode,
      name: "rb-denied-node",
      disk: "—/247.9Gi",
      disk_volumes: [],
      disk_reason: "Access denied (nodes/proxy RBAC required)",
    };

    expect(getNodeDiskSortValue(gpuNode)).toBeCloseTo(343_618_883_584 / 2_129_040_162_816, 4);
    expect(getNodeDiskSortValue(unloadedNode)).toBe(-1);
    expect(getNodeDiskSortValue(gpuNode)).toBeGreaterThan(getNodeDiskSortValue(unloadedNode));

    const multiTip = formatNodeDiskTooltip(gpuNode);
    expect(multiTip).toContain("3 volumes");
    expect(multiTip).toContain("/dev/root");
    expect(multiTip).toContain("/dev/md0");
    expect(multiTip).toContain("/dev/sda1");

    const deniedTip = formatNodeDiskTooltip(unloadedNode, { nodesProxyForbidden: true });
    expect(deniedTip).toContain("nodes/proxy RBAC required");
    expect(deniedTip).toContain("247.9Gi");

    // Visible-row window selects only on-screen nodes + small buffer, excluding large overscan
    const manyNodes = Array.from({ length: 200 }, (_, i) => ({
      ...gpuNode,
      name: `node-${i}`,
    }));
    const vis = computeVisibleNodeNames(manyNodes, VIRTUAL_ROW_HEIGHT * 50, VIRTUAL_ROW_HEIGHT * 10);
    expect(vis[0]).toBe("node-48");
    expect(vis[vis.length - 1]).toBe("node-61");
    expect(vis.length).toBeLessThanOrEqual(24);

    // Progressive node-metrics patches merge numerators onto denominators & preserve live metrics across watch heartbeats
    const patched = applyNodeMetricsPatchesToResources([gpuNode], [
      {
        name: "gpu-node-0",
        cpu_used: "7.24",
        mem_used: "76.7Gi",
        disk: "320.0Gi/1.9Ti",
        disk_volumes: gpuNode.disk_volumes,
        disk_reason: "",
      },
    ]);
    expect(patched[0].cpu).toBe("7.24/126.62");
    expect(patched[0].memory).toBe("76.7Gi/857.9Gi");

    const afterHeartbeat = applyWatchDeltaToSnapshot(
      {
        connected: true,
        current_context: "falcon-phx-gb-staging",
        contexts: ["falcon-phx-gb-staging"],
        cluster_catalog: [],
        current_namespace: "default",
        all_namespaces: true,
        namespaces: ["default"],
        resources: patched,
        events: [],
        helm_releases: [],
      },
      {
        category: "Node",
        upserts: [
          {
            ...gpuNode,
            cpu: "—/126.62",
            memory: "—/857.9Gi",
            disk: "—/13.9Ti",
            disk_volumes: [],
          },
        ],
      },
    );
    expect(afterHeartbeat.resources[0].cpu).toBe("7.24/126.62");
    expect(afterHeartbeat.resources[0].memory).toBe("76.7Gi/857.9Gi");
    expect(afterHeartbeat.resources[0].disk).toBe("320.0Gi/1.9Ti");
    expect(afterHeartbeat.resources[0].disk_volumes?.length).toBe(3);
  });

  it("derives kubelet-cadence rates without 0 B/s sawtooth, extracts multi-volume chart series, and splits gaps", () => {
    // 1. Kubelet updates network.time every 10s while drawer polls every 5s:
    //    sample 0 (t=0s, netTs=0s) -> null rate
    //    sample 1 (t=5s, netTs=10s, +100kB) -> 10,000 B/s
    //    sample 2 (t=10s, netTs=10s unchanged!) -> holds 10,000 B/s instead of dropping to 0 B/s
    //    sample 3 (t=60s, >35s gap!) -> gapBefore=true, resets rate to null
    const samples = [
      {
        timestamp_ms: 100_000,
        cpu_cores: 0.2,
        mem_used_bytes: 100_000_000,
        net_rx_bytes: 1_000_000,
        net_tx_bytes: 500_000,
        net_sample_time_ms: 100_000,
        source: "kubelet",
      },
      {
        timestamp_ms: 105_000,
        cpu_cores: 0.3,
        mem_used_bytes: 110_000_000,
        net_rx_bytes: 1_100_000,
        net_tx_bytes: 700_000,
        net_sample_time_ms: 110_000,
        source: "kubelet",
      },
      {
        timestamp_ms: 110_000,
        cpu_cores: 0.3,
        mem_used_bytes: 112_000_000,
        net_rx_bytes: 1_100_000,
        net_tx_bytes: 700_000,
        net_sample_time_ms: 110_000,
        source: "kubelet",
      },
      {
        timestamp_ms: 160_000,
        cpu_cores: 0.4,
        mem_used_bytes: 120_000_000,
        net_rx_bytes: 1_500_000,
        net_tx_bytes: 900_000,
        net_sample_time_ms: 160_000,
        source: "kubelet",
      },
    ];
    const { points } = deriveResourceSeries(samples, 300_000);
    expect(points).toHaveLength(4);
    expect(points[0].netRxRate).toBeNull();
    expect(points[1].netRxRate).toBeCloseTo(10_000, 1);
    expect(points[1].netTxRate).toBeCloseTo(20_000, 1);
    expect(points[2].netRxRate).toBeCloseTo(10_000, 1);
    expect(points[2].netTxRate).toBeCloseTo(20_000, 1);
    expect(points[3].gapBefore).toBe(true);
    expect(points[3].netRxRate).toBeNull();

    // 2. Segmented SVG paths break across gapBefore cleanly
    const paths = buildSegmentedPaths(
      [
        { x: 10, y: 50, gapBefore: false },
        { x: 20, y: 40, gapBefore: false },
        { x: 50, y: 30, gapBefore: true },
        { x: 60, y: 20, gapBefore: false },
      ],
      80,
    );
    expect(paths.line).toBe("M10,50 L20,40 M50,30 L60,20");
    expect(paths.isolated).toEqual([]);

    // 3. Multi-volume extraction filters read-only configMap/secret/projected mounts on Pods, keeps PVCs & emptyDir
    const podJson = {
      spec: {
        containers: [
          {
            resources: {
              requests: { cpu: "100m", memory: "128Mi" },
              limits: { cpu: "500m", memory: "256Mi", "ephemeral-storage": "1Gi" },
            },
          },
        ],
        volumes: [
          { name: "data", persistentVolumeClaim: { claimName: "data-pvc" } },
          { name: "scratch", emptyDir: {} },
          { name: "cfg", configMap: { name: "app-cfg" } },
          { name: "tls", secret: { secretName: "app-tls" } },
          { name: "kube-api-access-xyz", projected: {} },
        ],
      },
    };
    const limits = extractResourceLimits("Pod", podJson);
    expect(limits.cpuLimitCores).toBeCloseTo(0.5, 4);
    expect(limits.memLimitBytes).toBe(256 * 1024 * 1024);
    expect(limits.fsLimitBytes).toBe(1024 * 1024 * 1024);

    const podSample = {
      timestamp_ms: 100_000,
      fs_used_bytes: 50 * 1024 * 1024,
      fs_capacity_bytes: 400 * 1024 * 1024 * 1024,
      volumes: [
        { name: "data", used_bytes: 6 * 1024 ** 3, capacity_bytes: 10 * 1024 ** 3, pvc_name: "data-pvc" },
        { name: "scratch", used_bytes: 200 * 1024 ** 2, capacity_bytes: 400 * 1024 ** 3 },
        { name: "cfg", used_bytes: 8192, capacity_bytes: 400 * 1024 ** 3 },
        { name: "tls", used_bytes: 4096, capacity_bytes: 400 * 1024 ** 3 },
        { name: "kube-api-access-xyz", used_bytes: 12288, capacity_bytes: 268_435_456 },
      ],
      source: "kubelet",
    };
    const chartVols = extractChartableVolumes("Pod", podSample, podJson, limits.fsLimitBytes);
    expect(chartVols.map((v) => v.id)).toEqual(["data", "ephemeral-storage", "scratch"]);
    expect(chartVols[0].label).toBe("data (PVC)");
    expect(chartVols[0].pct).toBeCloseTo(60, 1);

    // 4. Ring buffer enforces MAX_TRACKED_METRICS_SCOPES LRU eviction and niceAxisTicks uses binary/decimal steps
    let hist = { byScope: {}, order: [] as string[] };
    for (let i = 0; i < MAX_TRACKED_METRICS_SCOPES + 3; i++) {
      const scope = resourceMetricsScope("ctx", "Pod", "ns", `pod-${i}`);
      hist = pushResourceMetricsSample(hist, scope, { timestamp_ms: 1000 + i, source: "kubelet" });
    }
    expect(hist.order).toHaveLength(MAX_TRACKED_METRICS_SCOPES);
    expect(Object.keys(hist.byScope)).toHaveLength(MAX_TRACKED_METRICS_SCOPES);
    expect(niceAxisTicks(256 * 1024 * 1024, 3, 1024).at(-1)).toBeGreaterThanOrEqual(256 * 1024 * 1024);
  });

  it("preserves significant integer zeroes in decimal/binary byte formatting and rendered ResourceMetricsCharts", () => {
    // Regression checks for 100 / 120 / 200 integer values across kB / MB / GB
    expect(formatDecimalBytes(100_000)).toBe("100 kB");
    expect(formatDecimalBytes(120_000)).toBe("120 kB");
    expect(formatDecimalBytes(200_000)).toBe("200 kB");
    expect(formatDecimalBytes(200_000_000)).toBe("200 MB");
    expect(formatDecimalBytes(120_000_000_000)).toBe("120 GB");
    expect(formatDecimalBytes(10_000)).toBe("10 kB");
    expect(formatDecimalBytes(12_500)).toBe("12.5 kB");
    expect(formatDecimalBytes(1_500)).toBe("1.5 kB");
    expect(formatThroughputRate(100_000)).toBe("100 kB/s");
    expect(formatThroughputRate(120_000)).toBe("120 kB/s");
    expect(formatThroughputRate(200_000_000)).toBe("200 MB/s");

    expect(formatBinaryBytes(100 * 1024)).toBe("100 KiB");
    expect(formatBinaryBytes(120 * 1024 ** 2)).toBe("120 MiB");
    expect(formatBinaryBytes(200 * 1024 ** 3)).toBe("200 GiB");

    // Actual component render check: two Pod samples 1s apart increasing by 100_000 B (Net) and 120_000/200_000 B (Disk I/O)
    const podSamples = [
      {
        timestamp_ms: 1_700_000_000_000,
        cpu_cores: 0.1,
        mem_used_bytes: 100 * 1024 ** 2,
        net_rx_bytes: 199_900_000,
        net_tx_bytes: 119_900_000,
        net_sample_time_ms: 1_700_000_000_000,
        disk_read_bytes: 99_880_000,
        disk_write_bytes: 199_800_000,
        disk_io_time_ms: 1_700_000_000_000,
        source: "kubelet",
      },
      {
        timestamp_ms: 1_700_000_001_000,
        cpu_cores: 0.12,
        mem_used_bytes: 120 * 1024 ** 2,
        net_rx_bytes: 200_000_000,
        net_tx_bytes: 120_000_000,
        net_sample_time_ms: 1_700_000_001_000,
        disk_read_bytes: 100_000_000,
        disk_write_bytes: 200_000_000,
        disk_io_time_ms: 1_700_000_001_000,
        source: "kubelet",
      },
    ];
    const baseProps = {
      kind: "Pod",
      drawerJson: null,
      samples: podSamples,
      loading: false,
      paused: false,
      timeWindow: "5m" as const,
      selectedVolume: "all",
      memoryScale: "auto" as const,
      limits: extractResourceLimits("Pod", null),
      onTimeWindowChange: () => {},
      onDiskModeChange: () => {},
      onSelectVolume: () => {},
      onIoModeChange: () => {},
      onMemoryScaleChange: () => {},
      onTogglePause: () => {},
      onClear: () => {},
    };

    const rateHtml = renderToStaticMarkup(
      React.createElement(ResourceMetricsCharts, { ...baseProps, diskMode: "io", ioMode: "rate" }),
    );
    expect(rateHtml).toContain("↓ 100 kB/s · ↑ 100 kB/s");
    expect(rateHtml).toContain("Total 200 MB / 120 MB");
    expect(rateHtml).toContain("R 120 kB/s · W 200 kB/s");
    expect(rateHtml).toContain("Total 100 MB / 200 MB");
    expect(rateHtml).not.toContain("↓ 1 kB/s");
    expect(rateHtml).not.toContain("Total 2 MB");

    const totalHtml = renderToStaticMarkup(
      React.createElement(ResourceMetricsCharts, { ...baseProps, diskMode: "io", ioMode: "total" }),
    );
    expect(totalHtml).toContain("200 MB / 120 MB");
    expect(totalHtml).toContain("100 MB / 200 MB");
  });

  it("resolves and renders Pod Parent Resource chains (Deployment, StatefulSet, DaemonSet, standalone) and navigable target pages", () => {
    const basePod = {
      kind: "Pod",
      name: "web-7d9f8-abc",
      namespace: "prod",
      status: "Running",
      ready: "1/1",
      age: "1d",
      detail: "",
      containers: ["web"],
      ports: [],
      data_keys: [],
      controlled_by_kind: "ReplicaSet",
      controlled_by_name: "web-7d9f8",
    };

    // 1. Client-side ancestor lookup resolves Pod -> ReplicaSet -> Deployment before backend extras arrive
    const snapshotResources = [
      {
        kind: "ReplicaSet",
        name: "web-7d9f8",
        namespace: "prod",
        status: "Ready",
        ready: "3/3",
        age: "5d",
        detail: "",
        containers: [],
        ports: [],
        data_keys: [],
        controlled_by_kind: "Deployment",
        controlled_by_name: "web",
      },
      {
        kind: "Deployment",
        name: "web",
        namespace: "prod",
        status: "Ready",
        ready: "3/3",
        age: "10d",
        detail: "",
        containers: [],
        ports: [],
        data_keys: [],
      },
      {
        kind: "CustomResourceDefinition",
        name: "rollouts.argoproj.io",
        namespace: "",
        status: "Namespaced",
        ready: "Rollout",
        age: "30d",
        detail: "argoproj.io",
        containers: [],
        ports: [],
        data_keys: [],
      },
    ];
    const clientChain = resolvePodParentChain(
      basePod,
      {
        metadata: {
          name: "web-7d9f8-abc",
          namespace: "prod",
          ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: "web-7d9f8", controller: true }],
        },
      },
      undefined,
      snapshotResources,
    );
    expect(clientChain.map((p) => `${p.kind}/${p.name}:${p.direct}`)).toEqual([
      "Deployment/web:false",
      "ReplicaSet/web-7d9f8:true",
    ]);

    // 2. Rendered ResourceDetails shows Parent Resource section with Deployment + sub-controller ReplicaSet
    const podHtml = renderToStaticMarkup(
      React.createElement(ResourceDetails, {
        selectedResource: basePod,
        drawerJson: {
          metadata: {
            name: "web-7d9f8-abc",
            namespace: "prod",
            ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: "web-7d9f8", controller: true }],
          },
          spec: { nodeName: "worker-01" },
          status: { phase: "Running" },
        },
        allResources: snapshotResources,
        allEvents: [],
        extraPods: [],
        extraResources: [],
        extraEvents: [],
        parentResources: [
          { kind: "Deployment", name: "web", namespace: "prod", status: "Ready", ready: "3/3", direct: false, controller: true },
          { kind: "ReplicaSet", name: "web-7d9f8", namespace: "prod", status: "Ready", ready: "3/3", direct: true, controller: true },
        ],
        formatCreatedDetailed: () => "1d",
        formatAgeShort: () => "1d",
        statusClass: (s) => (s === "Ready" || s === "Running" ? "ok" : ""),
        onSelectNamespace: () => {},
        onOpenResourceByRef: () => {},
        onPortForward: () => {},
      }),
    );
    expect(podHtml).toContain("Parent Resource");
    expect(podHtml).toContain("Deployment");
    expect(podHtml).toContain("web");
    expect(podHtml).toContain("↳ ReplicaSet");
    expect(podHtml).toContain("web-7d9f8");
    expect(podHtml).toContain("3/3");

    // 3. Standalone Pod renders explicit Standalone Pod message once drawerJson loads
    const standaloneHtml = renderToStaticMarkup(
      React.createElement(ResourceDetails, {
        selectedResource: { ...basePod, name: "debug-pod", controlled_by_kind: "", controlled_by_name: "" },
        drawerJson: { metadata: { name: "debug-pod", namespace: "prod" }, spec: {}, status: { phase: "Running" } },
        allResources: [],
        allEvents: [],
        extraPods: [],
        extraResources: [],
        extraEvents: [],
        parentResources: [],
        formatCreatedDetailed: () => "1d",
        formatAgeShort: () => "1d",
        statusClass: () => "",
        onSelectNamespace: () => {},
        onOpenResourceByRef: () => {},
        onPortForward: () => {},
      }),
    );
    expect(standaloneHtml).toContain("Parent Resource");
    expect(standaloneHtml).toContain("None (Standalone Pod)");

    // 4. Navigable target category resolution maps workloads and known CRDs to their pages
    expect(resolveNavigableTargetCategory("Deployment", snapshotResources)).toEqual({
      category: "Deployment",
      resourceKind: "Deployment",
    });
    expect(resolveNavigableTargetCategory("StatefulSet", snapshotResources)).toEqual({
      category: "StatefulSet",
      resourceKind: "StatefulSet",
    });
    expect(resolveNavigableTargetCategory("DaemonSet", snapshotResources)).toEqual({
      category: "DaemonSet",
      resourceKind: "DaemonSet",
    });
    expect(resolveNavigableTargetCategory("Rollout", snapshotResources)).toEqual({
      category: "CR:rollouts.argoproj.io",
      resourceKind: "CR:rollouts.argoproj.io",
    });
    expect(resolveNavigableTargetCategory("UnknownWidget", snapshotResources)).toEqual({
      category: null,
      resourceKind: "UnknownWidget",
    });
  });

  it("auto-clears stale NotFound and snapshot banners on recovery while preserving active action errors", () => {
    const podKey = "Pod:analytics/worker-02";

    // 1. inspect-json NotFound sets a resource-scoped sticky banner, survives background state polls,
    //    and auto-clears as soon as the recreated pod loads via resource-json or watch-delta
    const notFound = resolveBannerOnDetailMessage(
      null,
      {
        banner: 'Error from server (NotFound): pods "worker-02" not found',
        error: true,
        sourceOp: "inspect-json",
        kind: "Pod",
        namespace: "analytics",
        name: "worker-02",
        context: "prod-east",
      },
      "prod-east",
      true,
      podKey,
    );
    expect(notFound).toEqual({
      text: 'Error from server (NotFound): pods "worker-02" not found',
      isError: true,
      sticky: true,
      source: "resource",
      sourceOp: "inspect-json",
      resourceKey: podKey,
    });
    expect(resolveBannerOnState(notFound, null)).toEqual(notFound);
    expect(resolveBannerOnResourceLoaded(notFound, "Pod", "analytics", "worker-02")).toBeNull();

    // 2. Closing the drawer or opening another resource clears stale inspect/NotFound banners
    expect(resolveBannerOnDrawerClose(notFound)).toBeNull();
    expect(resolveBannerOnDrawerOpen(notFound)).toBeNull();

    // 3. Stale inspect-json errors for a closed drawer, different resource, or previous context are ignored
    expect(
      resolveBannerOnDetailMessage(
        null,
        {
          banner: 'Error from server (NotFound): pods "worker-02" not found',
          error: true,
          sourceOp: "inspect-json",
          kind: "Pod",
          namespace: "analytics",
          name: "worker-02",
          context: "prod-east",
        },
        "prod-east",
        false,
        podKey,
      ),
    ).toBeNull();
    expect(
      resolveBannerOnDetailMessage(
        null,
        {
          banner: 'Error from server (NotFound): pods "worker-02" not found',
          error: true,
          sourceOp: "inspect-json",
          kind: "Pod",
          namespace: "analytics",
          name: "worker-02",
          context: "prod-east",
        },
        "prod-east",
        true,
        "Pod:analytics/worker-03",
      ),
    ).toBeNull();
    expect(
      resolveBannerOnDetailMessage(
        null,
        {
          banner: 'Error from server (NotFound): pods "worker-02" not found',
          error: true,
          sourceOp: "inspect-json",
          kind: "Pod",
          namespace: "analytics",
          name: "worker-02",
          context: "prod-east",
        },
        "staging-west",
        true,
        podKey,
      ),
    ).toBeNull();

    // 4. Non-NotFound action errors (e.g. distroless shell warning) survive same-pod watch refreshes,
    //    but clear when switching to another resource
    const shellErr = resolveBannerOnDetailMessage(
      null,
      {
        banner: "Container 'app' in pod 'worker-02' does not have a shell (/bin/sh).",
        error: true,
        sourceOp: "exec-shell",
        kind: "Pod",
        namespace: "analytics",
        name: "worker-02",
        context: "prod-east",
      },
      "prod-east",
      true,
      podKey,
    );
    expect(resolveBannerOnResourceLoaded(shellErr, "Pod", "analytics", "worker-02")).toEqual(shellErr);
    expect(resolveBannerOnResourceLoaded(shellErr, "Pod", "analytics", "worker-03")).toBeNull();

    // 5. Cluster snapshot errors clear automatically once a healthy snapshot arrives
    const snapErr = resolveBannerOnState(null, "Unable to connect to the server: i/o timeout");
    expect(snapErr?.source).toBe("snapshot");
    expect(resolveBannerOnState(snapErr, null)).toBeNull();
  });

  it("resets Pod metrics history when a recreated Pod gets a new metadata.uid and drops stale samples", () => {
    const scope = resourceMetricsScope("prod-east", "Pod", "analytics", "worker-02");
    let state = pushResourceMetricsSample(
      { byScope: {}, order: [] },
      scope,
      { timestamp_ms: 1_000, cpu_cores: 0.25, mem_used_bytes: 3_900_000, pod_uid: "uid-old", source: "kubelet" },
      "uid-old",
    );
    // Reconciling the same UID keeps existing samples intact
    state = reconcileResourceMetricsUid(state, scope, "uid-old");
    expect(state.byScope[scope]).toHaveLength(1);

    // When the Pod is recreated with a new UID under the same name, old samples are cleared
    state = reconcileResourceMetricsUid(state, scope, "uid-new");
    expect(state.byScope[scope]).toBeUndefined();
    expect(state.uidByScope?.[scope]).toBe("uid-new");

    // Late in-flight kubelet sample from the old UID is rejected
    state = pushResourceMetricsSample(
      state,
      scope,
      { timestamp_ms: 2_000, cpu_cores: 0.5, mem_used_bytes: 4_000_000, pod_uid: "uid-old", source: "kubelet" },
      "uid-new",
    );
    expect(state.byScope[scope]).toBeUndefined();

    // Fresh sample for the new UID starts a clean series
    state = pushResourceMetricsSample(
      state,
      scope,
      { timestamp_ms: 3_000, cpu_cores: 0.01, mem_used_bytes: 512_000, pod_uid: "uid-new", source: "kubelet" },
      "uid-new",
    );
    expect(state.byScope[scope]).toHaveLength(1);
    expect(state.byScope[scope][0].mem_used_bytes).toBe(512_000);
  });
});
