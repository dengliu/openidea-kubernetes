export interface ClusterContextInfo {
  name: string;
  cluster: string;
  server: string;
  user: string;
  namespace: string;
  source: string;
  short_name: string;
  version: string;
  distro: string;
  nodes?: number | null;
  last_seen: string;
  hotbar_pinned: boolean;
  hotbar_order?: number | null;
}

export interface ContainerStateBadge {
  name: string;
  state: "running" | "terminated" | "waiting" | string;
  ready: boolean;
  reason: string;
  is_init: boolean;
  is_ephemeral?: boolean;
  is_sidecar?: boolean;
  started_at?: string;
  finished_at?: string;
  exit_code?: number | null;
  container_id?: string;
}

export interface NodeDiskVolume {
  name: string;
  used_bytes: number;
  capacity_bytes: number;
  available_bytes?: number;
  inodes_used?: number;
  inodes_total?: number;
}

export interface PodVolumeUsage {
  name: string;
  used_bytes: number;
  capacity_bytes: number;
  available_bytes?: number;
  pvc_name?: string;
}

export interface ResourceMetricsSample {
  timestamp_ms: number;
  cpu_cores?: number | null;
  cpu_sample_time_ms?: number | null;
  mem_used_bytes?: number | null;
  fs_used_bytes?: number | null;
  fs_capacity_bytes?: number | null;
  fs_label?: string | null;
  fs_rootfs_bytes?: number | null;
  fs_logs_bytes?: number | null;
  disk_read_bytes?: number | null;
  disk_write_bytes?: number | null;
  disk_io_time_ms?: number | null;
  net_rx_bytes?: number | null;
  net_tx_bytes?: number | null;
  net_sample_time_ms?: number | null;
  pod_count?: number | null;
  pod_uid?: string | null;
  volumes?: PodVolumeUsage[];
  disk_volumes?: NodeDiskVolume[];
  source: "kubelet" | "metrics-api" | "unavailable" | string;
  note?: string;
}

export interface NodeMetricPatch {
  name: string;
  cpu?: string;
  cpu_used?: string;
  memory?: string;
  mem_used?: string;
  disk?: string;
  disk_volumes?: NodeDiskVolume[];
  disk_reason?: string;
}

export interface ClusterResource {
  kind: string;
  name: string;
  namespace: string;
  status: string;
  ready: string;
  age: string;
  detail: string;
  containers: string[];
  ports: string[];
  data_keys: string[];
  container_states?: ContainerStateBadge[];
  cpu?: string;
  memory?: string;
  disk?: string;
  disk_volumes?: NodeDiskVolume[];
  disk_reason?: string;
  restarts?: number;
  controlled_by_kind?: string;
  controlled_by_name?: string;
  pod_ip?: string;
  host_ip?: string;
  node_name?: string;
  qos?: string;
  labels?: string[];
}

export interface ParentResourceInfo {
  kind: string;
  name: string;
  namespace: string;
  api_version?: string;
  controller?: boolean;
  status?: string;
  ready?: string;
  direct?: boolean;
  crd_name?: string;
}

export interface ClusterEvent {
  kind: string;
  object: string;
  namespace: string;
  reason: string;
  message: string;
  event_type: string;
  count: number;
  last_seen: string;
}

export interface HelmRelease {
  name: string;
  namespace: string;
  revision: string;
  status: string;
  chart: string;
  app_version: string;
  updated: string;
}

export interface CategoryPageInfo {
  category: string;
  limit: number;
  request_token?: string;
  continue_token: string;
  remaining_count?: number | null;
  loaded_count: number;
  page_index: number;
  mode: "replace" | "append" | string;
  resource_version?: string;
  namespace_versions?: Record<string, string>;
  watch_supported?: boolean;
}

export interface RemoteSearchState {
  requestId: number;
  category: string;
  query: string;
  scopeKey: string;
  loading: boolean;
  resources: ClusterResource[];
  events: ClusterEvent[];
  totalMatches: number;
  scannedTotal: number;
  truncated: boolean;
  error: string | null;
}

export interface ClusterSnapshot {
  connected: boolean;
  error?: string | null;
  current_context: string;
  contexts: string[];
  cluster_catalog: ClusterContextInfo[];
  current_namespace: string;
  all_namespaces: boolean;
  selected_namespaces?: string[];
  namespaces: string[];
  resources: ClusterResource[];
  events: ClusterEvent[];
  helm_releases: HelmRelease[];
  page_info?: Record<string, CategoryPageInfo>;
  overview_counts?: Record<string, number>;
}

export interface WorkspaceManifest {
  kind: string;
  name: string;
  namespace: string;
  path: string;
  fullPath: string;
  line: number;
  source?: "kubernetes" | "helm" | "kustomize";
  icon?: string;
}

export interface ColumnDef {
  id: string;
  label: string;
  defaultWidth: number;
  defaultVisible: boolean;
  align?: "left" | "center" | "right";
}

declare global {
  interface Window {
    openidea: {
      postMessage(msg: string): void;
      onMessage(cb: (msg: string) => void): void;
    };
  }
}
