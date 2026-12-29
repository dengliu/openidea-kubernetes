import React, { useEffect, useMemo, useRef, useState } from "react";
import { PodTerminal, dispatchPtyEvent } from "./PodTerminal";
import { autoFitColumnWidths, tableColumns, type ColumnLayout, type TextMeasurer } from "./columns";
import { ResourceDetails, bytesToUnits, cpuUnitsToNumber, unitsToBytes } from "./ResourceDetails";
import { ResourceMetricsCharts } from "./ResourceMetricsCharts";
import {
  clearResourceMetricsScope,
  DRAWER_METRICS_POLL_MS,
  extractResourceLimits,
  extractWorkloadLabelSelector,
  pushResourceMetricsSample,
  reconcileResourceMetricsUid,
  resourceMetricsScope,
  type DiskCardMode,
  type IoChartMode,
  type MemoryScaleMode,
  type MetricsTimeWindow,
  type ResourceHistoryState,
} from "./resourceMetrics";
import type {
  CategoryPageInfo,
  ClusterContextInfo,
  ClusterEvent,
  ClusterResource,
  ClusterSnapshot,
  ColumnDef,
  ContainerStateBadge,
  NodeDiskVolume,
  NodeMetricPatch,
  ParentResourceInfo,
  RemoteSearchState,
  ResourceMetricsSample,
  WorkspaceManifest,
} from "./types";

const AVATAR_PALETTE = [
  "#a855f7",
  "#0d9488",
  "#2563eb",
  "#b91c1c",
  "#15803d",
  "#1d4ed8",
  "#c2410c",
  "#db2777",
  "#0369a1",
  "#4f46e5",
];

function avatarColor(name: string): string {
  let h = 2166136261;
  const s = String(name || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return AVATAR_PALETTE[h % AVATAR_PALETTE.length];
}

function shortBadge(c?: Partial<ClusterContextInfo> | string): string {
  if (typeof c === "object" && c && c.short_name) return c.short_name;
  const name = typeof c === "string" ? c : String((c && c.name) || "");
  const parts = name.split(/[-_./]+/).filter(Boolean);
  if (parts.length >= 3) return (parts[0][0] + parts[1][0] + parts[2][0]).toUpperCase();
  if (parts.length === 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 3).toUpperCase();
}

function parseKubeOrHelmTimestamp(raw?: string): number {
  if (!raw) return Number.NaN;
  const trimmed = raw.trim();
  const direct = Date.parse(trimmed);
  if (!Number.isNaN(direct)) return direct;
  const withoutTzAbbrev = trimmed.replace(/\s+[A-Z]{2,5}$/, "");
  return Date.parse(withoutTzAbbrev);
}

/** Converts an ISO timestamp (`2026-10-31T00:30:56Z`), Helm timestamp, or duration string (`6d22h`) into compact Freelens Age (`6d22h`, `20h`, `45m`). */
export function formatCompactAge(raw?: string): string {
  if (!raw) return "-";
  if (/^(?:\d+[smhd])+$/.test(raw.trim())) return raw.trim();
  const ts = parseKubeOrHelmTimestamp(raw);
  if (Number.isNaN(ts)) return raw;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  if (days >= 10) return `${days}d`;
  if (days >= 1) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  if (hours >= 1) return mins > 0 && hours < 10 ? `${hours}h${mins}m` : `${hours}h`;
  if (mins >= 10) return `${mins}m`;
  if (mins >= 1) return `${mins}m${secs}s`;
  return `${diffSec}s`;
}

/** Formats an ISO/Helm timestamp for the Detail Drawer `Created` row in America/Los_Angeles (PDT/PST) like Freelens (`6d 22h 8m ago (2026-10-30 17:30:56 PDT)`). */
function formatCreatedDetailed(raw?: string): string {
  if (!raw) return "-";
  const ts = parseKubeOrHelmTimestamp(raw);
  if (Number.isNaN(ts)) return raw;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (mins > 0 || parts.length === 0) parts.push(`${mins}m`);
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
      timeZoneName: "short",
    });
    const p = Object.fromEntries(dtf.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
    const formatted = `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} ${p.timeZoneName || "PT"}`;
    return `${parts.join(" ")} ago (${formatted})`;
  } catch {
    return `${parts.join(" ")} ago (${raw})`;
  }
}

interface SidebarGroup {
  id: string;
  label: string;
  leafKind?: string;
  items?: Array<{ kind: string; label: string }>;
}

function SidebarIcon({ id }: { id: string }) {
  switch (id) {
    case "favorites":
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z" />
        </svg>
      );
    case "cluster":
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="m22.1 14.3c-.1 0-.1 0 0 0-.1 0-.1 0-.2 0s-.3 0-.4 0-.1 0-.2 0c-.4 0-.8-.1-1.1-.2-.1-.1-.2-.1-.2-.2l-.3-.1c.1-.9.1-1.9-.1-2.8-.3-1.1-.6-2-1.2-2.8l.2-.2c0-.1 0-.2.1-.3.3-.3.6-.4.9-.7.1 0 .1-.1.2-.1.1-.1.2-.1.3-.2 0 0 .1 0 .1-.1.3-.2.3-.6.1-.9-.1-.1-.3-.2-.5-.2s-.3.1-.4.2-.1.1-.1.1c-.1.1-.2.2-.3.3 0 0-.1.1-.1.1-.3.3-.5.5-.8.7 0 .1 0 .1-.1.1h-.1l-.2.2c-.3-.3-.5-.5-.8-.8-1.2-.9-2.7-1.5-4.2-1.7v-.3c-.1-.1-.1-.1-.2-.3 0-.3 0-.7.1-1.1 0-.1 0-.1 0-.2s0-.2.1-.4v-.1c0-.4-.3-.7-.6-.7-.2 0-.3.1-.4.2s-.2.3-.2.5v.1c0 .1 0 .3.1.4v.2c0 .4.1.8.1 1.1 0 .1-.1.2-.2.3v.3c-.4 0-.7.1-1.1.2-1.8.3-3.1 1.1-4.2 2.2l-.2-.2h-.1c-.1 0-.1 0-.2-.1-.3-.1-.6-.3-.8-.6s-.1-.1-.1-.1c-.2-.2-.2-.3-.3-.4 0 0-.1 0-.1-.1-.2-.1-.4-.1-.5-.1-.2 0-.4.1-.5.2-.2.2-.1.6.2.9s.1.1.1.1c.1.1.2.1.3.2.1 0 .1.1.2.1.4.2.7.4.9.6.1.1.1.2.1.3l.2.2c0 .1-.1.1-.1.2-1 1.6-1.4 3.5-1.1 5.3l-.3.1c0 .1-.1.2-.2.2-.3.1-.7.2-1.1.2-.1 0-.1 0-.2 0s-.2 0-.4 0h-.1s0 0-.1 0c-.4.1-.6.4-.5.7s.3.5.6.5h.2.1c.1 0 .2-.1.4-.1.1 0 .1-.1.2-.1.4-.1.7-.3 1-.3.1 0 .2.1.3.1h.3c.5 1.5 1.4 2.8 2.6 3.8.3.2.6.4.9.6l-.1.3c0 .1.1.2 0 .3-.1.3-.3.6-.5.9 0 .1-.1.1-.1.2-.1.1-.1.2-.2.3 0 0 0 .1-.1.1-.2.3 0 .7.3.9.1 0 .2.1.2.1.2 0 .5-.2.6-.4s0-.1.1-.1c.1-.1.1-.2.1-.4 0-.1 0-.1.1-.2.1-.4.2-.7.4-1 .2-.1.3-.1.3-.2l.1-.3c.9.3 1.8.5 2.8.5.6 0 1.2-.1 1.7-.2.4-.1.7-.2 1-.3l.1.2c.1 0 .2.1.3.2.2.3.3.6.4 1 0 .1 0 .1.1.2 0 .1.1.2.1.4 0 0 0 .1.1.1.1.2.4.4.6.4.1 0 .2 0 .2-.1.1-.1.3-.2.3-.4s0-.3 0-.5 0-.1-.1-.1c-.1-.1-.1-.2-.2-.3 0-.1-.1-.1-.1-.2-.2-.3-.4-.6-.5-.9 0-.1 0-.2 0-.3l.1-.2c1.1-.6 2-1.5 2.6-2.6.4-.6.6-1.2.8-1.8h.2c.1 0 .1-.1.3-.1.3 0 .7.2 1 .3.1 0 .1.1.2.1.1.1.2.1.4.1h.1.1.2c.3 0 .6-.2.6-.5.1-.1-.1-.4-.4-.5zm-9.3-1-.9.4-.9-.4-.2-.9.6-.8h1l.6.8zm5.2-2.1c.2.7.2 1.4.1 2l-3.1-.9c-.3-.1-.4-.4-.4-.6 0-.1.1-.2.1-.2l2.4-2.2c.5.6.7 1.2.9 1.9zm-1.7-3.1-2.6 1.9c-.2.1-.5.1-.7-.1-.1-.1-.1-.1-.1-.2l-.2-3.3c1.4.1 2.6.7 3.6 1.7zm-5.8-1.7c.2 0 .4-.1.6-.1l-.2 3.2c0 .3-.2.5-.5.5-.1 0-.2 0-.2-.1l-2.7-1.8c.8-.8 1.8-1.4 3-1.7zm-4 2.9 2.4 2.1c.2.2.2.5.1.7-.1.1-.1.1-.2.2l-3.1.9c-.2-1.3.1-2.7.8-3.9zm-.5 5.4 3.2-.5c.3 0 .5.2.6.4v.3l-1.2 2.9c-1.2-.6-2.1-1.8-2.6-3.1zm7.3 4c-.5.1-.9.2-1.4.2-.7 0-1.4-.1-2-.3l1.6-2.9c.2-.2.4-.3.6-.1.1.1.2.1.2.2l1.5 2.8c-.1 0-.3.1-.5.1zm3.9-2.8c-.5.8-1.2 1.4-1.9 1.9l-1.3-3c-.1-.2 0-.5.3-.6.1 0 .2-.1.3-.1l3.2.5c-.1.5-.3.9-.6 1.3z" />
        </svg>
      );
    case "nodes":
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="m8.7 4v16h6.7v-16zm3.3 13.3c-.3 0-.6-.3-.6-.6s.3-.6.6-.6.6.3.6.6-.3.6-.6.6zm2-6.8h-4v-1.2h4zm0-2.4h-4v-1.2h4z" />
          <path d="m16.6 5.1v13.8h6.2v-13.8zm2.9 11.2c-.3 0-.6-.3-.6-.6s.3-.6.6-.6.6.3.6.6-.1.6-.6.6zm1.7-4.9h-3.2v-1.3h3.2zm0-2.4h-3.2v-1.3h3.2z" />
          <path d="m1.2 5.1v13.8h6.2v-13.8zm3.3 11.2c-.3 0-.6-.3-.6-.6s.3-.7.6-.7.6.3.6.6-.3.7-.6.7zm1.5-4.9h-3.2v-1.3h3.2zm0-2.4h-3.2v-1.3h3.2z" />
        </svg>
      );
    case "workloads":
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="m12 7.47 4.25-2.47-4.25-2.44-4.25 2.44z" />
          <path d="m11.66 8.06-4.25-2.46v4.91l4.25 2.49z" />
          <path d="m12.34 8.06v4.94l4.25-2.45v-4.95z" />
          <path d="m16.93 15.94 4.26-2.45-4.26-2.49-4.25 2.45z" />
          <path d="m16.59 16.53-4.25-2.45v4.92l4.25 2.46z" />
          <path d="m17.26 16.53v4.91l4.26-2.44v-4.93z" />
          <path d="m7.07 15.94 4.25-2.45-4.25-2.49-4.25 2.49z" />
          <path d="m6.74 16.53-4.26-2.46v4.93l4.26 2.46z" />
          <path d="m7.41 16.53v4.91l4.25-2.44v-4.93z" />
        </svg>
      );
    case "config":
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M3 13h2v-2H3v2zm0 4h2v-2H3v2zm0-8h2V7H3v2zm4 4h14v-2H7v2zm0 4h14v-2H7v2zM7 7v2h14V7H7z" />
        </svg>
      );
    case "network":
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M17 16l-4-4V8.82C14.16 8.4 15 7.3 15 6c0-1.66-1.34-3-3-3S9 4.34 9 6c0 1.3.84 2.4 2 2.82V12l-4 4H3v5h5v-3.05l4-4.2 4 4.2V21h5v-5h-4z" />
        </svg>
      );
    case "storage":
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M2 20h20v-4H2v4zm2-3h2v2H4v-2zM2 4v4h20V4H2zm4 3H4V5h2v2zm-4 7h20v-4H2v4zm2-3h2v2H4v-2z" />
        </svg>
      );
    case "namespaces":
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M11.99 18.54l-7.37-5.73L3 14.07l9 7 9-7-1.63-1.27-7.38 5.74zM12 16l7.36-5.73L21 9l-9-7-9 7 1.63 1.27L12 16z" />
        </svg>
      );
    case "events":
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z" />
        </svg>
      );
    case "helm":
      return (
        <svg width="18" height="18" viewBox="0 0 500 500" fill="currentColor" aria-hidden="true">
          <path d="M136.53,121.13c-.57-.54-1.19-1.13-1.81-1.72-12.62-12.12-22.38-26.14-28.28-42.7-1.65-4.64-2.9-9.37-2.68-14.36.02-.47.02-.95.05-1.42.45-6.45,4.76-9.7,11.06-8.18a27.33,27.33,0,0,1,5.73,2.2c6.89,3.46,12.51,8.56,17.67,14.17a112.53,112.53,0,0,1,21.72,33.43,8.3,8.3,0,0,0,.39.86c.07.13.22.21.56.52A176.36,176.36,0,0,1,241.97,79.07c-.18-.88-.28-1.55-.45-2.2a112.49,112.49,0,0,1-2.65-36.96,84.07,84.07,0,0,1,4.44-21.76,31.33,31.33,0,0,1,5.48-10.17,15.69,15.69,0,0,1,3.16-2.82,7.03,7.03,0,0,1,8.03-.06,17.28,17.28,0,0,1,5.84,6.73A53.05,53.05,0,0,1,271.09,26.51a112.5,112.5,0,0,1,2.12,33,95.6,95.6,0,0,1-3.49,19.91c7.12,1.31,14.21,2.33,21.15,3.98a186.38,186.38,0,0,1,20.44,6,188.32,188.32,0,0,1,19.77,8.57c6.35,3.16,12.39,6.94,18.72,10.54.21-.43.5-.95.71-1.5A108.66,108.66,0,0,1,383.4,60.25a37.76,37.76,0,0,1,11.82-6.88,17.25,17.25,0,0,1,3.68-.85c6.26-.72,8.89,3.22,9.36,7.93a29.94,29.94,0,0,1-.77,10.35A87.91,87.91,0,0,1,396.75,95.49c-6.79,10.97-14.85,20.85-25.09,28.83-.3.24-.57.52-1.08.99a177.78,177.78,0,0,1,26.59,30.88,10.96,10.96,0,0,1-1.69.3c-10.6.02-21.19-.02-31.79.05a4,4,0,0,1-3.17-1.69,147.88,147.88,0,0,0-88.18-46.55,143.36,143.36,0,0,0-30.28-1.17,146.41,146.41,0,0,0-82.54,31.81,140.07,140.07,0,0,0-16.98,15.84,4.73,4.73,0,0,1-3.86,1.76c-10.12-.07-20.24-.04-30.36-.03h-2.15c.62-2.41,6.84-10.94,13.88-18.55C125.31,132.27,130.88,126.88,136.53,121.13Z" />
          <path d="M394.53,347.91a176.64,176.64,0,0,1-23.97,27.16c.71.59,1.29,1.07,1.86,1.55A108.31,108.31,0,0,1,406.1,424.77a34.62,34.62,0,0,1,2.2,14.42,14.89,14.89,0,0,1-.75,3.69,7.21,7.21,0,0,1-8.16,5.02,22.23,22.23,0,0,1-6.76-2.01,51.23,51.23,0,0,1-9.18-5.82,107.59,107.59,0,0,1-32.94-46.71c-.19-.51-.39-1.02-.72-1.88a194.65,194.65,0,0,1-25.01,14.01,181.67,181.67,0,0,1-26.69,9.72,187.56,187.56,0,0,1-28.3,5.39c.17.84.26,1.51.44,2.16a109.17,109.17,0,0,1,2.97,36.44,80.8,80.8,0,0,1-4.42,22.48,78.25,78.25,0,0,1-4.16,8.74,13.39,13.39,0,0,1-2.34,2.97c-3.98,4.11-8.73,4.14-12.61-.07a27.28,27.28,0,0,1-3.91-5.62c-3.08-5.78-4.66-12.06-5.79-18.46a116.86,116.86,0,0,1-1.36-26.47,94.48,94.48,0,0,1,2.88-19.19c.14-.53.27-1.07.37-1.61.03-.14-.06-.3-.17-.74a176.12,176.12,0,0,1-80.97-24.99c-.41.91-.76,1.67-1.1,2.45a110.48,110.48,0,0,1-30.9,41.42,38.16,38.16,0,0,1-12.05,6.96,12.09,12.09,0,0,1-6.52.7,7.12,7.12,0,0,1-5.4-4.49c-1.42-3.42-1.17-6.99-.68-10.52a55.45,55.45,0,0,1,4.31-14.25A112.5,112.5,0,0,1,134.89,380.78c.46-.43.93-.86,1.38-1.3a3.76,3.76,0,0,0,.37-.66,178.9,178.9,0,0,1-28.47-31.32c.98-.08,1.64-.18,2.3-.18,10.51-.01,21.03.03,31.54-.04a4.71,4.71,0,0,1,3.7,1.63,146.95,146.95,0,0,0,39.4,28.88,139.95,139.95,0,0,0,49.7,14.77q70.68,6.87,121.6-42.85a7.65,7.65,0,0,1,5.99-2.44c9.8.12,19.61.05,29.41.05h2.53Z" />
          <path d="M350.74,197.76c2.79,0,5.47.19,8.11-.05,3-.27,5.14.8,7.32,2.81,12.61,11.62,25.36,23.1,38.06,34.63.64.58,1.29,1.14,2.11,1.87.76-.66,1.48-1.24,2.16-1.87q19.64-17.88,39.25-35.79a5.45,5.45,0,0,1,4.2-1.65c3.22.13,6.45.04,9.84.04V303.13c-1.72.5-24.88.6-27.64.06v-53.36l-.54-.25c-9.01,8.22-18.02,16.44-27.24,24.84-9.23-8.31-18.34-16.52-27.46-24.74l-.52.19c-.02,4.45-.01,8.91-.01,13.36q0,6.64,0,13.28v26.87h-27.43C350.45,301.61,350.21,203.72,350.74,197.76Z" />
          <path d="M97.63,197.88h27.26c.55,1.75.66,102.97.09,105.53H97.7c-.15-6.7-.05-13.38-.07-20.06-.02-6.62,0-13.25,0-20.04H63.85V303.05c-2.06.62-25.33.67-27.65.12V197.89H63.74v37.19c1.97.57,30.92.67,33.87.13.01-2.98.02-6.03.02-9.08q.01-4.74,0-9.49,0-4.63,0-9.25C97.63,204.32,97.63,201.24,97.63,197.88Z" />
          <path d="M157.58,303.37V198.19c1.62-.53,61.55-.74,65.46-.2v22.41c-.88.06-1.79.18-2.69.18q-16.01.02-32.02.01l-2.97,0v17.43H218.71V261.22H185.66c-.55,1.99-.71,15.82-.26,19.65.84.06,1.75.17,2.66.17q16.01.02,32.02.01h2.97V303.37Z" />
          <path d="M254.28,303.41c-.5-2.82-.4-103.6.1-105.52h27.16v77.76c1.17.06,2.09.15,3.01.15q16.13.01,32.26.01c.93,0,1.85,0,2.91,0v27.6Z" />
        </svg>
      );
    case "access":
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm0 10.99h7c-.53 4.12-3.28 7.79-7 8.94V12H5V6.3l7-3.11v8.8z" />
        </svg>
      );
    case "crd":
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M20.5 11H19V7c0-1.1-.9-2-2-2h-4V3.5C13 2.12 11.88 1 10.5 1S8 2.12 8 3.5V5H4c-1.1 0-1.99.9-1.99 2v3.8H3.5c1.49 0 2.7 1.21 2.7 2.7s-1.21 2.7-2.7 2.7H2V20c0 1.1.9 2 2 2h3.8v-1.5c0-1.49 1.21-2.7 2.7-2.7 1.49 0 2.7 1.21 2.7 2.7V22H17c1.1 0 2-.9 2-2v-4h1.5c1.38 0 2.5-1.12 2.5-2.5S21.88 11 20.5 11z" />
        </svg>
      );
    default:
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M4 8h4V4H4v4zm6 12h4v-4h-4v4zm-6 0h4v-4H4v4zm0-6h4v-4H4v4zm6 0h4v-4h-4v4zm6-10v4h4V4h-4zm-6 4h4V4h-4v4zm6 6h4v-4h-4v4zm0 6h4v-4h-4v4z" />
        </svg>
      );
  }
}

export function WorkspaceFileIcon({ icon }: { icon?: string }) {
  switch (icon) {
    case "helm-chart":
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-label="Helm chart" style={{ flexShrink: 0 }}>
          <path d="M3 2H13C14.105 2 15 2.895 15 4V8C14.164 7.372 13.126 7 12 7C9.239 7 7 9.239 7 12C7 12.711 7.149 13.387 7.417 14H3C1.895 14 1 13.105 1 12V4C1 2.895 1.895 2 3 2Z" fill="var(--fl-bg-subtle, #43454A)" />
          <path d="M3 2H13C14.105 2 15 2.895 15 4V8C14.692 7.769 14.357 7.572 14 7.416V6H11V7.101C10.659 7.17 10.326 7.275 10.004 7.411V6H6V13H7.101C7.171 13.348 7.278 13.682 7.417 14H3C1.895 14 1 13.105 1 12V4C1 2.895 1.895 2 3 2ZM2 6V12C2 12.552 2.448 13 3 13H5V6H2ZM2 5H5V3H3C2.448 3 2 3.448 2 4V5ZM6 5H10V3H6V5ZM11 5H14V4C14 3.448 13.552 3 13 3H11V5Z" fill="currentColor" opacity="0.7" />
          <circle cx="12" cy="12" r="2.15" stroke="#4AB0B8" strokeWidth="1.15" />
          <path d="M12 8.3V9.85M12 14.15V15.7M8.3 12H9.85M14.15 12H15.7M9.38 9.38L10.48 10.48M13.52 13.52L14.62 14.62M14.62 9.38L13.52 10.48M10.48 13.52L9.38 14.62" stroke="#4AB0B8" strokeWidth="1.05" strokeLinecap="round" />
        </svg>
      );
    case "helm-values":
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-label="Helm values" style={{ flexShrink: 0 }}>
          <path d="M4 1H11C12.105 1 13 1.895 13 3V7.101C12.677 7.034 12.343 7 12 7C9.239 7 7 9.239 7 12C7 13.126 7.372 14.164 8 15H4C2.895 15 2 14.105 2 13V3C2 1.895 2.895 1 4 1Z" fill="var(--fl-bg-subtle, #43454A)" />
          <path d="M4 1H11C12.105 1 13 1.895 13 3V7.101C12.677 7.034 12.343 7 12 7V3C12 2.448 11.552 2 11 2H4C3.448 2 3 2.448 3 3V13C3 13.552 3.448 14 4 14H7.416C7.572 14.357 7.768 14.692 8 15H4C2.895 15 2 14.105 2 13V3C2 1.895 2.895 1 4 1Z" fill="currentColor" opacity="0.7" />
          <rect x="4.5" y="4.25" width="6" height="1.1" rx="0.55" fill="currentColor" opacity="0.7" />
          <rect x="4.5" y="7" width="4" height="1.1" rx="0.55" fill="currentColor" opacity="0.7" />
          <rect x="4.5" y="9.75" width="2.2" height="1.1" rx="0.55" fill="currentColor" opacity="0.7" />
          <circle cx="12" cy="12" r="2.15" stroke="#4AB0B8" strokeWidth="1.15" />
          <path d="M12 8.3V9.85M12 14.15V15.7M8.3 12H9.85M14.15 12H15.7M9.38 9.38L10.48 10.48M13.52 13.52L14.62 14.62M14.62 9.38L13.52 10.48M10.48 13.52L9.38 14.62" stroke="#4AB0B8" strokeWidth="1.05" strokeLinecap="round" />
        </svg>
      );
    case "helm-template":
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-label="Helm template" style={{ flexShrink: 0 }}>
          <circle cx="8" cy="8" r="3.7" stroke="#4AB0B8" strokeWidth="1.35" />
          <path d="M8 1.45V4.3M8 11.7V14.55M1.45 8H4.3M11.7 8H14.55M3.37 3.37L5.38 5.38M10.62 10.62L12.63 12.63M12.63 3.37L10.62 5.38M5.38 10.62L3.37 12.63" stroke="#4AB0B8" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      );
    case "kustomize":
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-label="Kustomization" style={{ flexShrink: 0 }}>
          <path d="M3 2H13C14.105 2 15 2.895 15 4V8C14.164 7.372 13.126 7 12 7C9.239 7 7 9.239 7 12C7 12.711 7.149 13.387 7.417 14H3C1.895 14 1 13.105 1 12V4C1 2.895 1.895 2 3 2Z" fill="var(--fl-bg-subtle, #43454A)" />
          <path d="M3 2H13C14.105 2 15 2.895 15 4V8C14.692 7.769 14.357 7.572 14 7.416V6H11V7.101C10.659 7.17 10.326 7.275 10.004 7.411V6H6V13H7.101C7.171 13.348 7.278 13.682 7.417 14H3C1.895 14 1 13.105 1 12V4C1 2.895 1.895 2 3 2ZM2 6V12C2 12.552 2.448 13 3 13H5V6H2ZM2 5H5V3H3C2.448 3 2 3.448 2 4V5ZM6 5H10V3H6V5ZM11 5H14V4C14 3.448 13.552 3 13 3H11V5Z" fill="currentColor" opacity="0.7" />
          <rect x="8.35" y="8.35" width="4.5" height="4.5" rx="1" fill="#2A203E" stroke="#A571F7" strokeWidth="1.1" />
          <rect x="10.55" y="10.55" width="4.7" height="4.7" rx="1" fill="#3B2A5A" stroke="#A571F7" strokeWidth="1.1" />
        </svg>
      );
    case "kustomize-patch":
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-label="Kustomize patch" style={{ flexShrink: 0 }}>
          <rect x="2" y="2" width="8.2" height="8.2" rx="1.6" fill="#2A203E" stroke="#A571F7" strokeWidth="1.2" />
          <rect x="5.8" y="5.8" width="8.2" height="8.2" rx="1.6" fill="#3B2A5A" stroke="#A571F7" strokeWidth="1.2" />
          <path d="M9.9 8.15V11.65M8.15 9.9H11.65" stroke="#A571F7" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      );
    default:
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-label="Kubernetes manifest" style={{ flexShrink: 0 }}>
          <polygon points="12,1.65 20.44,5.72 22.53,14.85 16.69,22.18 7.31,22.18 1.47,14.85 3.56,5.72" fill="#548AF7" stroke="#548AF7" strokeWidth="1.6" strokeLinejoin="round" />
          <circle cx="12" cy="12.3" r="4.8" stroke="#ffffff" strokeWidth="1.7" />
          <circle cx="12" cy="12.3" r="1.4" fill="#ffffff" />
        </svg>
      );
  }
}

const SIDEBAR_TREE: SidebarGroup[] = [
  {
    id: "favorites",
    label: "Favorites",
    items: [{ kind: "WorkloadsOverview", label: "Overview" }],
  },
  {
    id: "cluster",
    label: "Cluster",
    leafKind: "ClusterOverview",
  },
  {
    id: "nodes",
    label: "Nodes",
    leafKind: "Node",
  },
  {
    id: "workloads",
    label: "Workloads",
    items: [
      { kind: "WorkloadsOverview", label: "Overview" },
      { kind: "Pod", label: "Pods" },
      { kind: "Deployment", label: "Deployments" },
      { kind: "DaemonSet", label: "Daemon Sets" },
      { kind: "StatefulSet", label: "Stateful Sets" },
      { kind: "ReplicaSet", label: "Replica Sets" },
      { kind: "ReplicationController", label: "Replication Controllers" },
      { kind: "Job", label: "Jobs" },
      { kind: "CronJob", label: "Cron Jobs" },
    ],
  },
  {
    id: "config",
    label: "Config",
    items: [
      { kind: "ConfigMap", label: "Config Maps" },
      { kind: "Secret", label: "Secrets" },
      { kind: "ResourceQuota", label: "Resource Quotas" },
      { kind: "LimitRange", label: "Limit Ranges" },
      { kind: "HorizontalPodAutoscaler", label: "Horizontal Pod Autoscalers" },
      { kind: "PodDisruptionBudget", label: "Pod Disruption Budgets" },
      { kind: "PriorityClass", label: "Priority Classes" },
      { kind: "RuntimeClass", label: "Runtime Classes" },
      { kind: "Lease", label: "Leases" },
      { kind: "MutatingWebhookConfiguration", label: "Mutating Webhook Configs" },
      { kind: "ValidatingWebhookConfiguration", label: "Validating Webhook Configs" },
    ],
  },
  {
    id: "network",
    label: "Network",
    items: [
      { kind: "Service", label: "Services" },
      { kind: "Endpoints", label: "Endpoints" },
      { kind: "EndpointSlice", label: "Endpoint Slices" },
      { kind: "Ingress", label: "Ingresses" },
      { kind: "IngressClass", label: "Ingress Classes" },
      { kind: "NetworkPolicy", label: "Network Policies" },
    ],
  },
  {
    id: "storage",
    label: "Storage",
    items: [
      { kind: "PersistentVolumeClaim", label: "Persistent Volume Claims" },
      { kind: "PersistentVolume", label: "Persistent Volumes" },
      { kind: "StorageClass", label: "Storage Classes" },
    ],
  },
  {
    id: "namespaces",
    label: "Namespaces",
    leafKind: "Namespace",
  },
  {
    id: "events",
    label: "Events",
    leafKind: "Event",
  },
  {
    id: "access",
    label: "Access Control",
    items: [
      { kind: "ServiceAccount", label: "Service Accounts" },
      { kind: "ClusterRole", label: "Cluster Roles" },
      { kind: "Role", label: "Roles" },
      { kind: "ClusterRoleBinding", label: "Cluster Role Bindings" },
      { kind: "RoleBinding", label: "Role Bindings" },
    ],
  },
  {
    id: "crd",
    label: "Custom Resources",
    items: [{ kind: "CustomResourceDefinition", label: "Definitions" }],
  },
  {
    id: "helm",
    label: "Helm",
    items: [{ kind: "HelmRelease", label: "Releases" }],
  },
  {
    id: "catalog",
    label: "Catalog & Workspace",
    items: [
      { kind: "ClusterCatalog", label: "Clusters" },
      { kind: "Workspace", label: "Workspace YAML" },
    ],
  },
];

const NAVIGABLE_RESOURCE_KINDS = new Set<string>(
  SIDEBAR_TREE.flatMap((g) => [
    ...(g.leafKind ? [g.leafKind] : []),
    ...(g.items ? g.items.map((i) => i.kind) : []),
  ]).filter((k) => !["WorkloadsOverview", "ClusterOverview", "ClusterCatalog", "Workspace"].includes(k)),
);

/**
 * Resolves a referenced Kubernetes resource `kind` (and optional CRD name) to the
 * sidebar/tab category page it belongs to, or `null` when only the detail drawer can open.
 */
export function resolveNavigableTargetCategory(
  kind: string,
  allResources: ClusterResource[],
  crdName?: string,
): { category: string | null; resourceKind: string } {
  if (kind.startsWith("CR:")) {
    return { category: kind, resourceKind: kind };
  }
  if (NAVIGABLE_RESOURCE_KINDS.has(kind)) {
    return { category: kind, resourceKind: kind };
  }
  if (crdName && crdName.trim()) {
    const crKey = `CR:${crdName.trim()}`;
    return { category: crKey, resourceKind: crKey };
  }
  const crd = allResources.find(
    (r) => r.kind === "CustomResourceDefinition" && (r.ready || "").toLowerCase() === kind.toLowerCase(),
  );
  if (crd?.name) {
    const crKey = `CR:${crd.name}`;
    return { category: crKey, resourceKind: crKey };
  }
  return { category: null, resourceKind: kind };
}

const POD_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 230, defaultVisible: true },
  { id: "warning", label: "⚠", defaultWidth: 38, defaultVisible: true, align: "center" },
  { id: "namespace", label: "Namespace", defaultWidth: 120, defaultVisible: true },
  { id: "containers", label: "Containers", defaultWidth: 105, defaultVisible: true },
  { id: "cpu", label: "CPU", defaultWidth: 80, defaultVisible: true, align: "right" },
  { id: "memory", label: "Memory", defaultWidth: 95, defaultVisible: true, align: "right" },
  { id: "restarts", label: "Restarts", defaultWidth: 80, defaultVisible: true },
  { id: "controlled_by", label: "Controlled By", defaultWidth: 125, defaultVisible: true },
  { id: "ip", label: "IP", defaultWidth: 120, defaultVisible: false },
  { id: "node", label: "Node", defaultWidth: 190, defaultVisible: false },
  { id: "qos", label: "QoS", defaultWidth: 95, defaultVisible: false },
  { id: "age", label: "Age", defaultWidth: 80, defaultVisible: true },
  { id: "status", label: "Status", defaultWidth: 105, defaultVisible: true },
];

const NODE_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 220, defaultVisible: true },
  { id: "node_cpu", label: "CPU", defaultWidth: 96, defaultVisible: true },
  { id: "node_memory", label: "Memory", defaultWidth: 106, defaultVisible: true },
  { id: "node_disk", label: "Disk", defaultWidth: 120, defaultVisible: true },
  { id: "node_roles", label: "Roles", defaultWidth: 95, defaultVisible: true },
  { id: "node_taints", label: "Taints", defaultWidth: 65, defaultVisible: true },
  { id: "node_version", label: "Version", defaultWidth: 88, defaultVisible: true },
  { id: "node_ip", label: "Internal IP", defaultWidth: 118, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 74, defaultVisible: true },
  { id: "node_schedulable", label: "Schedulable", defaultWidth: 92, defaultVisible: true },
  { id: "node_conditions", label: "Conditions", defaultWidth: 115, defaultVisible: true },
  { id: "node_instance", label: "Instance Type", defaultWidth: 140, defaultVisible: false },
  { id: "node_group", label: "Node Group", defaultWidth: 110, defaultVisible: false },
  { id: "node_kernel", label: "Kernel Version", defaultWidth: 150, defaultVisible: false },
];

const DEPLOYMENT_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 230, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 125, defaultVisible: true },
  { id: "ready", label: "Replicas", defaultWidth: 90, defaultVisible: false },
  { id: "wl_ready", label: "Ready", defaultWidth: 75, defaultVisible: true },
  { id: "wl_desired", label: "Desired", defaultWidth: 80, defaultVisible: true },
  { id: "wl_updated", label: "Updated", defaultWidth: 80, defaultVisible: true },
  { id: "wl_available", label: "Available", defaultWidth: 85, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 85, defaultVisible: true },
  { id: "wl_conditions", label: "Conditions", defaultWidth: 160, defaultVisible: true },
];

const DAEMONSET_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 230, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 125, defaultVisible: true },
  { id: "wl_desired", label: "Desired", defaultWidth: 80, defaultVisible: true },
  { id: "wl_ready", label: "Current", defaultWidth: 80, defaultVisible: true },
  { id: "wl_ready_cnt", label: "Ready", defaultWidth: 75, defaultVisible: true },
  { id: "wl_updated", label: "Updated", defaultWidth: 80, defaultVisible: true },
  { id: "wl_available", label: "Available", defaultWidth: 85, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 85, defaultVisible: true },
];

const STATEFULSET_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 230, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 125, defaultVisible: true },
  { id: "ready", label: "Pods", defaultWidth: 85, defaultVisible: true },
  { id: "wl_ready", label: "Ready", defaultWidth: 80, defaultVisible: true },
  { id: "wl_desired", label: "Desired", defaultWidth: 80, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 85, defaultVisible: true },
];

const REPLICASET_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 240, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 125, defaultVisible: true },
  { id: "wl_desired", label: "Desired", defaultWidth: 80, defaultVisible: true },
  { id: "wl_ready", label: "Current", defaultWidth: 80, defaultVisible: true },
  { id: "wl_ready_cnt", label: "Ready", defaultWidth: 80, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 85, defaultVisible: true },
];

const JOB_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 240, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 125, defaultVisible: true },
  { id: "ready", label: "Completions", defaultWidth: 110, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 85, defaultVisible: true },
  { id: "status", label: "Conditions", defaultWidth: 120, defaultVisible: true },
];

const CRONJOB_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 230, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 125, defaultVisible: true },
  { id: "ready", label: "Schedule", defaultWidth: 130, defaultVisible: true },
  { id: "cj_suspend", label: "Suspend", defaultWidth: 85, defaultVisible: true },
  { id: "restarts", label: "Active", defaultWidth: 75, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 85, defaultVisible: true },
];

const SERVICE_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 220, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 125, defaultVisible: true },
  { id: "svc_type", label: "Type", defaultWidth: 105, defaultVisible: true },
  { id: "ip", label: "Cluster IP", defaultWidth: 125, defaultVisible: true },
  { id: "ready", label: "Ports", defaultWidth: 160, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 85, defaultVisible: true },
  { id: "svc_status", label: "Status", defaultWidth: 95, defaultVisible: true },
];

const CONFIGMAP_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 250, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 130, defaultVisible: true },
  { id: "cm_keys", label: "Keys", defaultWidth: 280, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 90, defaultVisible: true },
];

const SECRET_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 240, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 130, defaultVisible: true },
  { id: "cm_keys", label: "Keys", defaultWidth: 180, defaultVisible: true },
  { id: "svc_type", label: "Type", defaultWidth: 180, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 90, defaultVisible: true },
];

const PVC_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 230, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 125, defaultVisible: true },
  { id: "node", label: "Storage class", defaultWidth: 150, defaultVisible: true },
  { id: "ready", label: "Size", defaultWidth: 95, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 85, defaultVisible: true },
  { id: "status", label: "Status", defaultWidth: 105, defaultVisible: true },
];

const PV_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 240, defaultVisible: true },
  { id: "node", label: "Storage Class", defaultWidth: 150, defaultVisible: true },
  { id: "ready", label: "Capacity", defaultWidth: 100, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 85, defaultVisible: true },
  { id: "status", label: "Status", defaultWidth: 110, defaultVisible: true },
];

const NAMESPACE_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 240, defaultVisible: true },
  { id: "ns_labels", label: "Labels", defaultWidth: 280, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 90, defaultVisible: true },
  { id: "status", label: "Status", defaultWidth: 110, defaultVisible: true },
];

const CRD_COLUMNS: ColumnDef[] = [
  { id: "crd_resource", label: "Resource", defaultWidth: 220, defaultVisible: true },
  { id: "detail", label: "Group", defaultWidth: 210, defaultVisible: true },
  { id: "ready", label: "Version", defaultWidth: 100, defaultVisible: true },
  { id: "svc_type", label: "Scope", defaultWidth: 110, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 90, defaultVisible: true },
];

const CR_INSTANCE_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 280, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 150, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 100, defaultVisible: true },
];

const CLUSTER_CATALOG_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 240, defaultVisible: true },
  { id: "source", label: "Source", defaultWidth: 90, defaultVisible: true },
  { id: "labels", label: "Labels", defaultWidth: 220, defaultVisible: true },
  { id: "distro", label: "Distro", defaultWidth: 90, defaultVisible: true },
  { id: "version", label: "Version", defaultWidth: 100, defaultVisible: true },
  { id: "nodes", label: "Nodes", defaultWidth: 80, defaultVisible: true },
  { id: "status", label: "Status", defaultWidth: 110, defaultVisible: true },
];

const STORAGE_CLASS_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 230, defaultVisible: true },
  { id: "ready", label: "Provisioner", defaultWidth: 220, defaultVisible: true },
  { id: "svc_type", label: "Reclaim Policy", defaultWidth: 130, defaultVisible: true },
  { id: "detail", label: "Volume Binding Mode", defaultWidth: 170, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 90, defaultVisible: true },
];

const HELM_RELEASE_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 210, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 130, defaultVisible: true },
  { id: "detail", label: "Chart", defaultWidth: 190, defaultVisible: true },
  { id: "ready", label: "Revision", defaultWidth: 90, defaultVisible: true },
  { id: "qos", label: "Version", defaultWidth: 110, defaultVisible: true },
  { id: "age", label: "Updated", defaultWidth: 105, defaultVisible: true },
  { id: "status", label: "Status", defaultWidth: 115, defaultVisible: true },
];

const GENERIC_RESOURCE_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 250, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 130, defaultVisible: true },
  { id: "ready", label: "Info", defaultWidth: 140, defaultVisible: true },
  { id: "detail", label: "Details", defaultWidth: 240, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 90, defaultVisible: true },
  { id: "status", label: "Status", defaultWidth: 115, defaultVisible: true },
];

const EVENT_COLUMNS: ColumnDef[] = [
  { id: "object", label: "Involved Object", defaultWidth: 200, defaultVisible: true },
  { id: "type", label: "Type", defaultWidth: 90, defaultVisible: true },
  { id: "message", label: "Message", defaultWidth: 360, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 130, defaultVisible: true },
  { id: "count", label: "Count", defaultWidth: 80, defaultVisible: true },
  { id: "age", label: "Age", defaultWidth: 90, defaultVisible: true },
];

const WORKSPACE_COLUMNS: ColumnDef[] = [
  { id: "name", label: "Name", defaultWidth: 220, defaultVisible: true },
  { id: "kind", label: "Kind", defaultWidth: 140, defaultVisible: true },
  { id: "namespace", label: "Namespace", defaultWidth: 130, defaultVisible: true },
  { id: "path", label: "File", defaultWidth: 260, defaultVisible: true },
];

function columnsForKind(kind: string): ColumnDef[] {
  if (kind.startsWith("CR:")) return CR_INSTANCE_COLUMNS;
  switch (kind) {
    case "Pod":
      return POD_COLUMNS;
    case "Node":
      return NODE_COLUMNS;
    case "Deployment":
      return DEPLOYMENT_COLUMNS;
    case "DaemonSet":
      return DAEMONSET_COLUMNS;
    case "StatefulSet":
      return STATEFULSET_COLUMNS;
    case "ReplicaSet":
    case "ReplicationController":
      return REPLICASET_COLUMNS;
    case "Job":
      return JOB_COLUMNS;
    case "CronJob":
      return CRONJOB_COLUMNS;
    case "Service":
      return SERVICE_COLUMNS;
    case "ConfigMap":
      return CONFIGMAP_COLUMNS;
    case "Secret":
      return SECRET_COLUMNS;
    case "PersistentVolumeClaim":
      return PVC_COLUMNS;
    case "PersistentVolume":
      return PV_COLUMNS;
    case "StorageClass":
      return STORAGE_CLASS_COLUMNS;
    case "Namespace":
      return NAMESPACE_COLUMNS;
    case "CustomResourceDefinition":
      return CRD_COLUMNS;
    case "HelmRelease":
      return HELM_RELEASE_COLUMNS;
    case "ClusterCatalog":
      return CLUSTER_CATALOG_COLUMNS;
    case "Event":
      return EVENT_COLUMNS;
    case "Workspace":
      return WORKSPACE_COLUMNS;
    default:
      return GENERIC_RESOURCE_COLUMNS;
  }
}

function statusClass(status: string): "ok" | "warn" | "err" {
  const low = String(status || "").toLowerCase();
  if (
    low.includes("err") ||
    low.includes("fail") ||
    low.includes("crash") ||
    low.includes("notready") ||
    low.includes("backoff") ||
    low.includes("oom")
  ) {
    return "err";
  }
  if (
    low.includes("pend") ||
    low.includes("prog") ||
    low.includes("scal") ||
    low.includes("warn") ||
    low.includes("terminat") ||
    low.includes("creating")
  ) {
    return "warn";
  }
  return "ok";
}

export const VIRTUAL_ROW_HEIGHT = 28;
export const VIRTUAL_OVERSCAN = 20;
export const VIRTUAL_THRESHOLD = 100;
export const NS_OPTION_ROW_HEIGHT = 30;
export const NS_VIEWPORT_HEIGHT = 288;
export const DEFAULT_BATCH_SIZE = 200;
export const SOFT_AUTO_LOAD_CAP = 3000;
export const AUTO_LOAD_PREFETCH_PX = 560;

export function shouldTriggerAutoLoadMore(params: {
  hasMore: boolean;
  isLoading: boolean;
  hasSearch: boolean;
  rawLoadedCount: number;
  softCap?: number;
  scrollTop: number;
  viewportHeight: number;
  scrollHeight: number;
  prefetchPx?: number;
}): boolean {
  const {
    hasMore,
    isLoading,
    hasSearch,
    rawLoadedCount,
    softCap = SOFT_AUTO_LOAD_CAP,
    scrollTop,
    viewportHeight,
    scrollHeight,
    prefetchPx = AUTO_LOAD_PREFETCH_PX,
  } = params;
  if (!hasMore || isLoading || rawLoadedCount <= 0 || rawLoadedCount >= softCap) {
    return false;
  }
  if (hasSearch && scrollHeight <= viewportHeight + 40) {
    return false;
  }
  return scrollTop + viewportHeight >= scrollHeight - prefetchPx;
}

export function computeVirtualWindow(
  totalRows: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight = VIRTUAL_ROW_HEIGHT,
  overscan = VIRTUAL_OVERSCAN,
  threshold = VIRTUAL_THRESHOLD,
): { start: number; end: number; topPadPx: number; bottomPadPx: number } {
  if (totalRows <= threshold || rowHeight <= 0) {
    return { start: 0, end: totalRows, topPadPx: 0, bottomPadPx: 0 };
  }
  const safeHeight = Math.max(120, viewportHeight || 600);
  const firstVisible = Math.max(0, Math.floor(scrollTop / rowHeight));
  const visibleCount = Math.ceil(safeHeight / rowHeight);
  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(totalRows, firstVisible + visibleCount + overscan);
  return {
    start,
    end,
    topPadPx: start * rowHeight,
    bottomPadPx: Math.max(0, (totalRows - end) * rowHeight),
  };
}

export function formatPaginationStatus(
  pageInfo: CategoryPageInfo | undefined,
  filteredCount: number,
  rawCount: number,
  hasSearch: boolean,
): {
  subheaderText: string;
  rangeText: string;
  estTotal: number;
  totalPages: number | null;
  hasMore: boolean;
  pageIndex: number;
  isAppend: boolean;
} {
  if (!pageInfo) {
    const label = hasSearch
      ? `${filteredCount.toLocaleString()} of ${rawCount.toLocaleString()} items`
      : `${filteredCount.toLocaleString()} items`;
    return {
      subheaderText: label,
      rangeText: label,
      estTotal: rawCount,
      totalPages: null,
      hasMore: false,
      pageIndex: 1,
      isAppend: false,
    };
  }
  const pageIndex = Math.max(1, pageInfo.page_index || 1);
  const limit = Math.max(1, pageInfo.limit || 100);
  const hasMore = Boolean(pageInfo.continue_token);
  const isAppend = pageInfo.mode === "append" && rawCount > limit;
  const rem = pageInfo.remaining_count ?? 0;

  if (isAppend) {
    const estTotal = rawCount + rem;
    const rangeText = hasMore
      ? `${rawCount.toLocaleString()} of ${estTotal.toLocaleString()} loaded`
      : `${rawCount.toLocaleString()} items`;
    const subheaderText = hasSearch
      ? `${filteredCount.toLocaleString()} matching (${rangeText})`
      : rangeText;
    return {
      subheaderText,
      rangeText,
      estTotal,
      totalPages: null,
      hasMore,
      pageIndex,
      isAppend: true,
    };
  }

  const offset = (pageIndex - 1) * limit;
  const estTotal = offset + rawCount + rem;
  const isPaged = hasMore || pageIndex > 1;
  if (!isPaged) {
    const label = hasSearch
      ? `${filteredCount.toLocaleString()} of ${rawCount.toLocaleString()} items`
      : `${rawCount.toLocaleString()} items`;
    return {
      subheaderText: label,
      rangeText: label,
      estTotal: rawCount,
      totalPages: 1,
      hasMore: false,
      pageIndex: 1,
      isAppend: false,
    };
  }

  const startNum = rawCount > 0 ? offset + 1 : 0;
  const endNum = offset + rawCount;
  const rangeText =
    rawCount > 0
      ? `${startNum.toLocaleString()}–${endNum.toLocaleString()} of ${estTotal.toLocaleString()} items`
      : `0 of ${estTotal.toLocaleString()} items`;
  const subheaderText = hasSearch
    ? `${filteredCount.toLocaleString()} matching (${startNum.toLocaleString()}–${endNum.toLocaleString()} of ${estTotal.toLocaleString()})`
    : rangeText;
  const totalPages = estTotal > 0 ? Math.max(pageIndex, Math.ceil(estTotal / limit)) : null;
  return {
    subheaderText,
    rangeText,
    estTotal,
    totalPages,
    hasMore,
    pageIndex,
    isAppend: false,
  };
}

export function resolveSelectedNamespaces(
  snapshot: Pick<ClusterSnapshot, "all_namespaces" | "selected_namespaces" | "current_namespace">,
): string[] {
  if (snapshot.all_namespaces) return [];
  const list = Array.from(
    new Set((snapshot.selected_namespaces || []).map((s) => s.trim()).filter(Boolean)),
  );
  if (list.length > 0) return list;
  const fallback = (snapshot.current_namespace || "").trim() || "default";
  return [fallback];
}

export function toggleNamespaceInSelection(
  currentSelected: string[],
  allNamespaces: boolean,
  clickedNs: string,
): { allNamespaces: boolean; selectedNamespaces: string[] } {
  const target = clickedNs.trim();
  if (!target) {
    return { allNamespaces, selectedNamespaces: currentSelected };
  }
  if (allNamespaces) {
    return { allNamespaces: false, selectedNamespaces: [target] };
  }
  const normalized = Array.from(new Set(currentSelected.map((s) => s.trim()).filter(Boolean)));
  if (normalized.includes(target)) {
    const remaining = normalized.filter((n) => n !== target);
    if (remaining.length === 0) {
      return { allNamespaces: true, selectedNamespaces: [] };
    }
    return { allNamespaces: false, selectedNamespaces: remaining };
  }
  const added = [...normalized, target].sort();
  return { allNamespaces: false, selectedNamespaces: added };
}

export function formatNamespaceButtonLabel(
  allNamespaces: boolean,
  selectedNamespaces: string[],
): { label: string; tooltip: string } {
  if (allNamespaces || selectedNamespaces.length === 0) {
    return { label: "Namespace: All Namespaces", tooltip: "Namespace: All Namespaces" };
  }
  if (selectedNamespaces.length === 1) {
    return {
      label: `Namespace: ${selectedNamespaces[0]}`,
      tooltip: `Namespace: ${selectedNamespaces[0]}`,
    };
  }
  if (selectedNamespaces.length === 2) {
    return {
      label: `Namespaces: ${selectedNamespaces[0]}, ${selectedNamespaces[1]}`,
      tooltip: `Namespaces: ${selectedNamespaces.join(", ")}`,
    };
  }
  return {
    label: `Namespaces: ${selectedNamespaces[0]}, ${selectedNamespaces[1]} +${selectedNamespaces.length - 2}`,
    tooltip: `Namespaces (${selectedNamespaces.length}): ${selectedNamespaces.join(", ")}`,
  };
}

export const CLUSTER_SCOPED_KINDS = new Set<string>([
  "Node",
  "Namespace",
  "PersistentVolume",
  "StorageClass",
  "CustomResourceDefinition",
  "ClusterRole",
  "ClusterRoleBinding",
  "IngressClass",
  "PriorityClass",
  "RuntimeClass",
  "MutatingWebhookConfiguration",
  "ValidatingWebhookConfiguration",
]);

export function isClusterScopedResource(r: Pick<ClusterResource, "kind" | "namespace">): boolean {
  if (CLUSTER_SCOPED_KINDS.has(r.kind)) return true;
  if (r.kind.startsWith("CR:") && !r.namespace) return true;
  return false;
}

export function isResourceInNamespaceScope(
  r: Pick<ClusterResource, "kind" | "namespace">,
  allNamespaces: boolean,
  selectedNamespaceSet: ReadonlySet<string>,
): boolean {
  if (allNamespaces || isClusterScopedResource(r)) return true;
  return Boolean(r.namespace) && selectedNamespaceSet.has(r.namespace);
}

export function computeNamespaceScopeSignature(
  allNamespaces: boolean,
  selectedNamespaces: string[],
): string {
  if (allNamespaces || selectedNamespaces.length === 0) return "*";
  const uniq = Array.from(new Set(selectedNamespaces.map((s) => s.trim()).filter(Boolean))).sort();
  return uniq.length === 0 ? "*" : uniq.join(",");
}

export function pruneSnapshotToNamespaceScope(
  prev: ClusterSnapshot,
  nextScope: { allNamespaces: boolean; selectedNamespaces: string[] },
): ClusterSnapshot {
  const normalizedSelected = Array.from(
    new Set(nextScope.selectedNamespaces.map((s) => s.trim()).filter(Boolean)),
  );
  const effectiveAll = nextScope.allNamespaces || normalizedSelected.length === 0;
  const allowedSet = new Set(normalizedSelected);

  const mergedNamespacesSet = new Set<string>(prev.namespaces || []);
  for (const ns of normalizedSelected) {
    mergedNamespacesSet.add(ns);
  }
  for (const r of prev.resources || []) {
    if (r.kind === "Namespace" && r.name) mergedNamespacesSet.add(r.name);
    else if (r.namespace) mergedNamespacesSet.add(r.namespace);
  }
  const mergedNamespaces = Array.from(mergedNamespacesSet).filter(Boolean).sort();

  const nextResources = effectiveAll
    ? prev.resources || []
    : (prev.resources || []).filter((r) => isResourceInNamespaceScope(r, false, allowedSet));
  const nextEvents = effectiveAll
    ? prev.events || []
    : (prev.events || []).filter((ev) => Boolean(ev.namespace) && allowedSet.has(ev.namespace));
  const nextHelm = effectiveAll
    ? prev.helm_releases || []
    : (prev.helm_releases || []).filter((rel) => allowedSet.has(rel.namespace || "default"));
  const preservedNsCount = prev.overview_counts?.Namespace;

  return {
    ...prev,
    namespaces: mergedNamespaces,
    all_namespaces: effectiveAll,
    selected_namespaces: effectiveAll
      ? prev.selected_namespaces && prev.selected_namespaces.length > 0
        ? prev.selected_namespaces
        : [prev.current_namespace || "default"]
      : normalizedSelected,
    current_namespace: effectiveAll
      ? prev.current_namespace || "default"
      : normalizedSelected[0] || prev.current_namespace || "default",
    resources: nextResources,
    events: nextEvents,
    helm_releases: nextHelm,
    page_info: {},
    overview_counts: preservedNsCount !== undefined ? { Namespace: preservedNsCount } : {},
  };
}

export interface InFlightNamespaceSwitch {
  context: string;
  signature: string;
  sentAt: number;
}

export function classifyIncomingNamespaceSnapshot(
  incoming: ClusterSnapshot | undefined,
  pollCompleted: boolean,
  guard: InFlightNamespaceSwitch | null,
  hasPendingDebounce: boolean,
  nowMs: number,
): "accept" | "stale" | "accept_and_clear_guard" {
  if (!incoming || !guard) return "accept";
  if (incoming.current_context !== guard.context) return "accept_and_clear_guard";
  if (nowMs - guard.sentAt > 30_000) return "accept_and_clear_guard";
  if (hasPendingDebounce) return "stale";

  const incomingSig = computeNamespaceScopeSignature(
    Boolean(incoming.all_namespaces),
    resolveSelectedNamespaces(incoming),
  );
  if (incomingSig === guard.signature) {
    return "accept_and_clear_guard";
  }
  // Allow explicit server-side large-cluster Overview fallback (`all_namespaces: true` -> scoped with warning)
  if (!pollCompleted && guard.signature === "*" && Boolean(incoming.error)) {
    return "accept_and_clear_guard";
  }
  return "stale";
}

export function applyWatchDeltaToSnapshot(
  prev: ClusterSnapshot,
  delta: {
    category?: string;
    upserts?: ClusterResource[];
    deleted?: Array<{ kind: string; namespace: string; name: string }>;
    eventUpserts?: ClusterEvent[];
  },
): ClusterSnapshot {
  const allowedNsSet = prev.all_namespaces ? null : new Set(resolveSelectedNamespaces(prev));
  const rawUpserts = Array.isArray(delta.upserts) ? delta.upserts : [];
  const upserts = allowedNsSet
    ? rawUpserts.filter((item) => isResourceInNamespaceScope(item, false, allowedNsSet))
    : rawUpserts;
  const deleted = Array.isArray(delta.deleted) ? delta.deleted : [];
  const rawEventUpserts = Array.isArray(delta.eventUpserts) ? delta.eventUpserts : [];
  const eventUpserts = allowedNsSet
    ? rawEventUpserts.filter((ev) => Boolean(ev.namespace) && allowedNsSet.has(ev.namespace))
    : rawEventUpserts;
  if (upserts.length === 0 && deleted.length === 0 && eventUpserts.length === 0) {
    return prev;
  }

  let nextResources = prev.resources || [];
  let nextNamespaces = prev.namespaces || [];

  if (upserts.length > 0 || deleted.length > 0) {
    nextResources = nextResources.slice();
    const deletedKeys = new Set(deleted.map((d) => `${d.kind}:${d.namespace || ""}/${d.name}`));
    if (deletedKeys.size > 0) {
      nextResources = nextResources.filter((r) => !deletedKeys.has(`${r.kind}:${r.namespace || ""}/${r.name}`));
      const deletedNs = deleted.filter((d) => d.kind === "Namespace").map((d) => d.name);
      if (deletedNs.length > 0) {
        const delNsSet = new Set(deletedNs);
        nextNamespaces = nextNamespaces.filter((n) => !delNsSet.has(n));
      }
    }

    const idxByKey = new Map<string, number>();
    nextResources.forEach((r, idx) => {
      idxByKey.set(`${r.kind}:${r.namespace || ""}/${r.name}`, idx);
    });

    let nsChanged = false;
    const nsCopy = nextNamespaces.slice();
    for (const item of upserts) {
      const key = `${item.kind}:${item.namespace || ""}/${item.name}`;
      const existingIdx = idxByKey.get(key);
      if (existingIdx !== undefined) {
        const old = nextResources[existingIdx];
        if (item.kind === "Node") {
          const keepCpu = !hasLiveMetricUsage(item.cpu) && hasLiveMetricUsage(old.cpu);
          const keepMem = !hasLiveMetricUsage(item.memory) && hasLiveMetricUsage(old.memory);
          const keepDisk =
            !hasLiveMetricUsage(item.disk) &&
            (!item.disk_volumes || item.disk_volumes.length === 0) &&
            (hasLiveMetricUsage(old.disk) || (old.disk_volumes && old.disk_volumes.length > 0));
          nextResources[existingIdx] = {
            ...item,
            cpu: keepCpu ? old.cpu || "" : item.cpu || old.cpu || "",
            memory: keepMem ? old.memory || "" : item.memory || old.memory || "",
            disk: keepDisk ? old.disk || "" : item.disk || old.disk || "",
            disk_volumes: keepDisk
              ? old.disk_volumes
              : item.disk_volumes && item.disk_volumes.length > 0
                ? item.disk_volumes
                : old.disk_volumes,
            disk_reason: keepDisk ? old.disk_reason || "" : item.disk_reason || old.disk_reason || "",
          };
        } else {
          nextResources[existingIdx] = {
            ...item,
            cpu: item.cpu || old.cpu || "",
            memory: item.memory || old.memory || "",
          };
        }
      } else {
        idxByKey.set(key, nextResources.length);
        nextResources.push(item);
      }
      if (item.kind === "Namespace" && item.name && !nsCopy.includes(item.name)) {
        nsCopy.push(item.name);
        nsChanged = true;
      }
    }
    if (nsChanged) {
      nsCopy.sort();
      nextNamespaces = nsCopy;
    }
  }

  let nextEvents = prev.events || [];
  if (eventUpserts.length > 0) {
    nextEvents = nextEvents.slice();
    for (const ev of eventUpserts) {
      const idx = nextEvents.findIndex(
        (e) => e.namespace === ev.namespace && e.object === ev.object && e.reason === ev.reason,
      );
      if (idx >= 0) {
        nextEvents[idx] = ev;
      } else {
        if (nextEvents.length >= 2000) nextEvents.shift();
        nextEvents.push(ev);
      }
    }
  }

  const nextCounts = { ...(prev.overview_counts || {}) };
  const nextPageInfo = { ...(prev.page_info || {}) };
  if (delta.category) {
    const catCnt =
      delta.category === "Event"
        ? nextEvents.length
        : nextResources.filter((r) => r.kind === delta.category).length;
    nextCounts[delta.category] = catCnt;
    if (nextPageInfo[delta.category]) {
      nextPageInfo[delta.category] = {
        ...nextPageInfo[delta.category],
        loaded_count: catCnt,
      };
    }
  }

  return {
    ...prev,
    resources: nextResources,
    namespaces: nextNamespaces,
    events: nextEvents,
    overview_counts: nextCounts,
    page_info: nextPageInfo,
  };
}

export interface BannerState {
  text: string;
  isError: boolean;
  sticky?: boolean;
  source?: "snapshot" | "resource" | "editor-tab" | "action";
  sourceOp?: string;
  resourceKey?: string;
}

const RESOURCE_LOAD_BANNER_OPS = new Set(["inspect-json", "inspect", "open-resource-yaml"]);

export function isNotFoundBannerText(text: string): boolean {
  return /\(notfound\)|\bnot\s+found\b/i.test(text);
}

export function bannerMatchesResource(
  banner: BannerState,
  kind: string,
  namespace: string,
  name: string,
  requestedNamespace?: string,
): boolean {
  if (!banner.resourceKey || !kind || !name) return false;
  if (banner.resourceKey === `${kind}:${namespace}/${name}`) return true;
  if (requestedNamespace !== undefined && banner.resourceKey === `${kind}:${requestedNamespace}/${name}`) return true;
  if (banner.resourceKey === `${kind}:/${name}`) return true;
  return false;
}

export function resolveBannerOnState(
  prev: BannerState | null,
  snapshotError?: string | null,
): BannerState | null {
  if (snapshotError) {
    return { text: snapshotError, isError: true, sticky: true, source: "snapshot" };
  }
  if (!prev) return null;
  if (prev.source === "snapshot") return null;
  return prev.isError && prev.sticky ? prev : null;
}

export function resolveBannerOnResourceLoaded(
  prev: BannerState | null,
  kind: string,
  namespace: string,
  name: string,
  requestedNamespace?: string,
): BannerState | null {
  if (!prev) return null;
  if (!prev.isError) return null;
  if (prev.source !== "resource") return prev;
  if (!bannerMatchesResource(prev, kind, namespace, name, requestedNamespace)) {
    return null;
  }
  if (
    (prev.sourceOp && RESOURCE_LOAD_BANNER_OPS.has(prev.sourceOp)) ||
    isNotFoundBannerText(prev.text)
  ) {
    return null;
  }
  return prev;
}

export function resolveBannerOnDrawerOpen(prev: BannerState | null): BannerState | null {
  if (!prev) return null;
  if (!prev.isError || prev.source === "resource") return null;
  return prev;
}

export function resolveBannerOnDrawerClose(prev: BannerState | null): BannerState | null {
  if (!prev) return null;
  if (
    prev.source === "resource" &&
    ((prev.sourceOp && RESOURCE_LOAD_BANNER_OPS.has(prev.sourceOp)) || isNotFoundBannerText(prev.text))
  ) {
    return null;
  }
  return prev;
}

export function resolveBannerOnDetailMessage(
  prev: BannerState | null,
  msg: {
    banner?: string | null;
    error?: boolean;
    sourceOp?: string;
    kind?: string;
    namespace?: string;
    name?: string;
    context?: string;
  },
  activeContext: string,
  drawerOpen: boolean,
  selectedRowKey: string | null,
): BannerState | null {
  const msgCtx = typeof msg.context === "string" ? msg.context : "";
  if (msgCtx && activeContext && msgCtx !== activeContext) {
    return prev;
  }
  const sourceOp = typeof msg.sourceOp === "string" && msg.sourceOp ? msg.sourceOp : undefined;
  const kind = typeof msg.kind === "string" ? msg.kind : "";
  const ns = typeof msg.namespace === "string" ? msg.namespace : "";
  const name = typeof msg.name === "string" ? msg.name : "";
  const resKey = kind && name ? `${kind}:${ns}/${name}` : undefined;

  if (msg.banner) {
    const isErr = Boolean(msg.error);
    if (isErr && sourceOp === "inspect-json" && resKey) {
      const matchesSelected =
        Boolean(selectedRowKey) &&
        (selectedRowKey === resKey || selectedRowKey === `${kind}:/${name}`);
      if (!drawerOpen || !matchesSelected) {
        return prev;
      }
    }
    return {
      text: msg.banner,
      isError: isErr,
      sticky: isErr,
      source: resKey ? "resource" : "action",
      sourceOp,
      resourceKey: resKey,
    };
  }

  if (!msg.error && prev?.source === "resource" && kind && name) {
    if (bannerMatchesResource(prev, kind, ns, name)) {
      if (!sourceOp || prev.sourceOp === sourceOp || isNotFoundBannerText(prev.text)) {
        return null;
      }
    }
  }
  return prev;
}

export function computePollDelayMs(durationMs: number, itemCount: number): number {
  if (durationMs >= 2000 || itemCount >= 1500) return 15000;
  if (durationMs >= 800 || itemCount >= 400) return 10000;
  return 5000;
}

export function hasLiveMetricUsage(raw: string | undefined): boolean {
  if (!raw || !raw.includes("/")) return false;
  const u = raw.split("/")[0].trim();
  return Boolean(u && u !== "—" && u !== "-");
}

export interface ParsedNodeMetricRatio {
  usedText: string;
  totalText: string;
  hasUsage: boolean;
  usedVal: number;
  totalVal: number;
  pct: number;
}

export function parseNodeMetricRatio(
  raw: string | undefined,
  mode: "cpu" | "bytes",
): ParsedNodeMetricRatio | null {
  if (!raw || !raw.includes("/")) return null;
  const [uRaw = "", aRaw = ""] = raw.split("/");
  const aTrim = aRaw.trim();
  const totalVal = mode === "cpu" ? cpuUnitsToNumber(aTrim) : unitsToBytes(aTrim);
  if (!Number.isFinite(totalVal) || totalVal <= 0) return null;
  const uTrim = uRaw.trim();
  const hasUsage = Boolean(uTrim && uTrim !== "—" && uTrim !== "-");
  if (!hasUsage) {
    return {
      usedText: "—",
      totalText: aTrim,
      hasUsage: false,
      usedVal: -1,
      totalVal,
      pct: 0,
    };
  }
  const usedVal = mode === "cpu" ? cpuUnitsToNumber(uTrim) : unitsToBytes(uTrim);
  const pct = Number.isFinite(usedVal) ? Math.min(100, Math.max(0, (usedVal / totalVal) * 100)) : 0;
  return {
    usedText: uTrim,
    totalText: aTrim,
    hasUsage: true,
    usedVal: Number.isFinite(usedVal) ? usedVal : 0,
    totalVal,
    pct,
  };
}

export function getDiskSeverityColor(pct: number): string {
  if (pct >= 90) return "#d9534f";
  if (pct >= 80) return "#e08e2b";
  return "#00a7a0";
}

export function getNodeDiskSortValue(res: ClusterResource): number {
  const vols = res.disk_volumes;
  if (vols && vols.length > 0 && vols[0].capacity_bytes > 0) {
    return vols[0].used_bytes / vols[0].capacity_bytes;
  }
  const parsed = parseNodeMetricRatio(res.disk, "bytes");
  if (parsed && parsed.hasUsage && parsed.totalVal > 0) {
    return parsed.usedVal / parsed.totalVal;
  }
  return -1;
}

export function formatNodeDiskTooltip(
  res: ClusterResource,
  meta: { loading?: boolean; nodesProxyForbidden?: boolean } = {},
): string {
  const vols = res.disk_volumes;
  if (vols && vols.length > 0) {
    if (vols.length === 1) {
      const v = vols[0];
      const pct = v.capacity_bytes > 0 ? (v.used_bytes / v.capacity_bytes) * 100 : 0;
      return `Disk (${v.name}): ${pct.toFixed(1)}% (${bytesToUnits(v.used_bytes, 1)} / ${bytesToUnits(v.capacity_bytes, 1)})`;
    }
    const lines = [`Disks (${vols.length} volumes — showing highest usage):`];
    for (const v of vols) {
      const pct = v.capacity_bytes > 0 ? (v.used_bytes / v.capacity_bytes) * 100 : 0;
      lines.push(
        `${v.name}: ${pct.toFixed(1)}% (${bytesToUnits(v.used_bytes, 1)} / ${bytesToUnits(v.capacity_bytes, 1)})`,
      );
    }
    return lines.join("\n");
  }
  const parsed = parseNodeMetricRatio(res.disk, "bytes");
  if (parsed) {
    if (parsed.hasUsage) {
      return `Disk: ${parsed.pct.toFixed(1)}% (${parsed.usedText} / ${parsed.totalText})`;
    }
    if (res.disk_reason) {
      return `Disk: live usage unavailable (${res.disk_reason}; capacity: ${parsed.totalText})`;
    }
    if (meta.nodesProxyForbidden) {
      return `Disk: live usage unavailable (Access denied: nodes/proxy RBAC required; capacity: ${parsed.totalText})`;
    }
    if (meta.loading) {
      return `Disk: loading live usage… (capacity: ${parsed.totalText})`;
    }
    return `Disk: live usage unavailable (capacity: ${parsed.totalText})`;
  }
  return res.disk_reason ? `Disk: ${res.disk_reason}` : "Disk: metrics not available";
}

export function computeVisibleNodeNames(
  rows: ClusterResource[],
  scrollTop: number,
  viewportHeight: number,
  rowHeight = VIRTUAL_ROW_HEIGHT,
  buffer = 2,
  maxCount = 24,
): string[] {
  if (rows.length === 0 || rowHeight <= 0) return [];
  const safeHeight = Math.max(120, viewportHeight || 600);
  const firstVisible = Math.max(0, Math.floor(scrollTop / rowHeight));
  const visibleCount = Math.ceil(safeHeight / rowHeight);
  const start = Math.max(0, firstVisible - buffer);
  const end = Math.min(rows.length, firstVisible + visibleCount + buffer);
  const names: string[] = [];
  for (let i = start; i < end && names.length < maxCount; i++) {
    const r = rows[i];
    if (r && r.kind === "Node" && r.name) {
      names.push(r.name);
    }
  }
  return names;
}

function mergeMetricValue(existing: string | undefined, full: string | undefined, used: string | undefined): string {
  if (full && hasLiveMetricUsage(full)) return full;
  if (used && existing && existing.includes("/")) {
    const denom = existing.split("/")[1];
    if (denom) return `${used}/${denom}`;
  }
  if (full) return full;
  return existing || "";
}

export function applyNodeMetricsPatchesToResources(
  resources: ClusterResource[],
  patches: NodeMetricPatch[],
): ClusterResource[] {
  if (!resources.length || !patches.length) return resources;
  const byName = new Map<string, NodeMetricPatch>();
  for (const p of patches) {
    if (p && p.name) byName.set(p.name, p);
  }
  if (byName.size === 0) return resources;
  let changed = false;
  const next = resources.map((r) => {
    if (r.kind !== "Node") return r;
    const p = byName.get(r.name);
    if (!p) return r;
    changed = true;
    const nextCpu = mergeMetricValue(r.cpu, p.cpu, p.cpu_used);
    const nextMem = mergeMetricValue(r.memory, p.memory, p.mem_used);
    const nextDisk = p.disk !== undefined && p.disk !== "" ? p.disk : r.disk || "";
    const nextVols = p.disk_volumes !== undefined ? p.disk_volumes : r.disk_volumes;
    const nextReason = p.disk_reason !== undefined ? p.disk_reason : r.disk_reason || "";
    return {
      ...r,
      cpu: nextCpu,
      memory: nextMem,
      disk: nextDisk,
      disk_volumes: nextVols,
      disk_reason: nextReason,
    };
  });
  return changed ? next : resources;
}

export function isPluginWindowActive(
  doc: { visibilityState?: string; hasFocus?: () => boolean } | undefined,
): boolean {
  if (!doc) return true;
  if (doc.visibilityState && doc.visibilityState !== "visible") return false;
  if (typeof doc.hasFocus === "function" && !doc.hasFocus()) return false;
  return true;
}

const NON_PAGED_LOCAL_CATEGORIES = new Set<string>([
  "ClusterCatalog",
  "Workspace",
  "ClusterOverview",
  "WorkloadsOverview",
  "HelmRelease",
  "CustomResourceDefinition",
]);

export function shouldRunClusterGroundTruthSearch(
  category: string,
  rawQuery: string,
  pageInfo: CategoryPageInfo | undefined,
): boolean {
  if (!rawQuery.trim()) return false;
  if (NON_PAGED_LOCAL_CATEGORIES.has(category)) return false;
  return Boolean(pageInfo?.continue_token);
}

export function matchesResourceSearch(
  r: ClusterResource,
  rawQuery: string,
  knownNamespacesLower?: Set<string>,
): boolean {
  let effectiveQuery = rawQuery.trim();
  if (!effectiveQuery) return true;

  if (
    knownNamespacesLower &&
    r.kind !== "Ingress" &&
    r.kind !== "Node" &&
    r.kind !== "Namespace"
  ) {
    const slashIdx = effectiveQuery.indexOf("/");
    if (slashIdx > 0) {
      const nsPart = effectiveQuery.slice(0, slashIdx).trim().toLowerCase();
      if (knownNamespacesLower.has(nsPart)) {
        if ((r.namespace || "").toLowerCase() !== nsPart) return false;
        effectiveQuery = effectiveQuery.slice(slashIdx + 1).trim();
        if (!effectiveQuery) return true;
      }
    }
  }

  const tokens = effectiveQuery.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;

  const name = (r.name || "").toLowerCase();
  const ns = (r.namespace || "").toLowerCase();
  const status = (r.status || "").toLowerCase();
  const detail = (r.detail || "").toLowerCase();
  const ownerKind = (r.controlled_by_kind || "").toLowerCase();
  const ownerName = (r.controlled_by_name || "").toLowerCase();
  const podIp = (r.pod_ip || "").toLowerCase();
  const nodeName = (r.node_name || "").toLowerCase();

  return tokens.every((tok) => {
    if (tok.startsWith("ns:") || tok.startsWith("namespace:")) {
      const v = tok.slice(tok.indexOf(":") + 1);
      return !v || ns.includes(v);
    }
    if (tok.startsWith("node:")) {
      const v = tok.slice(5);
      return !v || nodeName.includes(v);
    }
    if (tok.startsWith("status:") || tok.startsWith("phase:")) {
      const v = tok.slice(tok.indexOf(":") + 1);
      return !v || status.includes(v);
    }
    if (tok.startsWith("ip:")) {
      const v = tok.slice(3);
      return !v || podIp.includes(v);
    }
    return (
      name.includes(tok) ||
      ns.includes(tok) ||
      status.includes(tok) ||
      detail.includes(tok) ||
      ownerKind.includes(tok) ||
      ownerName.includes(tok) ||
      podIp.includes(tok) ||
      nodeName.includes(tok)
    );
  });
}

export function matchesEventSearch(ev: ClusterEvent, rawQuery: string): boolean {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const msg = (ev.message || "").toLowerCase();
  const reason = (ev.reason || "").toLowerCase();
  const ns = (ev.namespace || "").toLowerCase();
  const obj = (ev.object || "").toLowerCase();
  const kind = (ev.kind || "").toLowerCase();
  const evType = (ev.event_type || "").toLowerCase();

  return tokens.every((tok) => {
    if (tok.startsWith("ns:") || tok.startsWith("namespace:")) {
      const v = tok.slice(tok.indexOf(":") + 1);
      return !v || ns.includes(v);
    }
    if (tok.startsWith("status:") || tok.startsWith("phase:")) {
      const v = tok.slice(tok.indexOf(":") + 1);
      return !v || evType.includes(v) || reason.includes(v);
    }
    const v = tok.includes(":") && (tok.startsWith("node:") || tok.startsWith("ip:"))
      ? tok.slice(tok.indexOf(":") + 1)
      : tok;
    return (
      msg.includes(v) ||
      reason.includes(v) ||
      ns.includes(v) ||
      obj.includes(v) ||
      kind.includes(v) ||
      evType.includes(v)
    );
  });
}

export function formatGroundTruthSearchSummary(
  remote: Pick<RemoteSearchState, "loading" | "totalMatches" | "scannedTotal" | "truncated" | "error">,
  shownCount: number,
  estTotal: number,
): string {
  const corpus = Math.max(remote.scannedTotal || 0, estTotal || 0);
  if (remote.loading) {
    return corpus > 0 ? `Searching ${corpus.toLocaleString()} items…` : "Searching cluster…";
  }
  if (remote.error) {
    return `${shownCount.toLocaleString()} local matches (cluster search unavailable)`;
  }
  if (remote.truncated) {
    return corpus > 0
      ? `First ${shownCount.toLocaleString()} of ${remote.totalMatches.toLocaleString()} matches across ${corpus.toLocaleString()} items`
      : `First ${shownCount.toLocaleString()} of ${remote.totalMatches.toLocaleString()} matches`;
  }
  const matchWord = remote.totalMatches === 1 ? "match" : "matches";
  return corpus > 0
    ? `${remote.totalMatches.toLocaleString()} ${matchWord} across ${corpus.toLocaleString()} items`
    : `${remote.totalMatches.toLocaleString()} ${matchWord}`;
}

function sendToBackend(payload: Record<string, unknown>) {
  if (typeof window !== "undefined" && window.openidea) {
    window.openidea.postMessage(JSON.stringify(payload));
  }
}

const LOG_TOKEN_RE =
  /(\d{4}[-/]\d\d[-/]\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?(?:Z|[+-]\d\d(?::?\d\d)?)?)?|\b\d\d:\d\d:\d\d(?:[.,]\d+)?\b)|(\b[IWEF]\d{4}\b|\b(?:FATAL|CRITICAL|SEVERE|ERROR|ERR|WARNING|WARN|INFO|DEBUG|TRACE)\b)|(\b[\w./-]+\.(?:go|rs|py|java|kt|ts|tsx|js|c|cc|cpp|h):\d+\b)|(\b[a-zA-Z_][\w.-]*=)|("(?:[^"\\]|\\.)*")|(\b(?:true|false|null)\b)/g;

function highlightSegment(text: string, keyPrefix: string): React.ReactNode[] {
  if (!text) return [];
  const nodes: React.ReactNode[] = [];
  let last = 0;
  LOG_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LOG_TOKEN_RE.exec(text)) !== null) {
    if (m.index > last) {
      nodes.push(text.slice(last, m.index));
    }
    const full = m[0];
    let cls = "";
    if (m[1]) cls = "fl-tok-time";
    else if (m[2]) {
      const u = full.toUpperCase();
      if (u.startsWith("E") || u.startsWith("F") || u === "CRITICAL" || u === "SEVERE") cls = "fl-tok-err";
      else if (u.startsWith("W")) cls = "fl-tok-warn";
      else cls = "fl-tok-info";
    } else if (m[3]) cls = "fl-tok-loc";
    else if (m[4]) cls = "fl-tok-key";
    else if (m[5]) cls = "fl-tok-str";
    else if (m[6]) cls = "fl-tok-kw";
    nodes.push(
      <span key={`${keyPrefix}-${m.index}`} className={cls}>
        {full}
      </span>,
    );
    last = m.index + full.length;
  }
  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes;
}

function DrawerLogViewer({ text }: { text: string }) {
  const [findOpen, setFindOpen] = useState(true);
  const [query, setQuery] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const [activeLineIdx, setActiveLineIdx] = useState<number | null>(null);
  const [fontZoom, setFontZoom] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);

  const lines = useMemo(() => (text || "").split("\n"), [text]);

  const searchRegex = useMemo(() => {
    if (!query) return null;
    try {
      const escaped = useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = wholeWord ? `\\b(?:${escaped})\\b` : escaped;
      return new RegExp(pattern, matchCase ? "g" : "gi");
    } catch {
      return null;
    }
  }, [query, matchCase, wholeWord, useRegex]);

  const matches = useMemo(() => {
    const list: { line: number; start: number; end: number }[] = [];
    if (!searchRegex) return list;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      searchRegex.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = searchRegex.exec(l)) !== null) {
        if (m[0].length === 0) {
          searchRegex.lastIndex++;
          continue;
        }
        list.push({ line: i, start: m.index, end: m.index + m[0].length });
        if (list.length >= 2000) return list;
      }
    }
    return list;
  }, [lines, searchRegex]);

  const curIdx = matches.length > 0 ? ((activeMatchIdx % matches.length) + matches.length) % matches.length : 0;

  useEffect(() => {
    const active = matches[curIdx];
    if (!active || !viewerRef.current) return;
    const row = viewerRef.current.querySelector(`[data-log-line="${active.line}"]`);
    row?.scrollIntoView({ block: "center" });
  }, [curIdx, matches]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      e.stopPropagation();
      setFindOpen(true);
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    } else if (mod && (e.key === "=" || e.key === "+")) {
      e.preventDefault();
      e.stopPropagation();
      setFontZoom((z) => Math.min(24, z + 1));
    } else if (mod && (e.key === "-" || e.key === "_")) {
      e.preventDefault();
      e.stopPropagation();
      setFontZoom((z) => Math.max(-5, z - 1));
    } else if (mod && e.key === "0") {
      e.preventDefault();
      e.stopPropagation();
      setFontZoom(0);
    } else if (e.key === "Escape" && findOpen) {
      e.preventDefault();
      e.stopPropagation();
      setFindOpen(false);
      viewerRef.current?.focus();
    }
  };

  let globalMatchCounter = 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }} onKeyDown={onKeyDown}>
      {findOpen && (
        <div className="fl-log-findbar">
          <div className="fl-log-find-box">
            <span style={{ color: "var(--fl-fg-muted)", fontSize: 12 }}>🔍</span>
            <input
              ref={findInputRef}
              className="fl-log-find-input"
              placeholder="Find"
              spellCheck={false}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveMatchIdx(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  setActiveMatchIdx((i) => i + (e.shiftKey ? -1 : 1));
                }
              }}
            />
            <button
              className={`fl-log-find-toggle ${matchCase ? "active" : ""}`}
              title="Match Case"
              onClick={() => setMatchCase((v) => !v)}
            >
              Cc
            </button>
            <button
              className={`fl-log-find-toggle ${wholeWord ? "active" : ""}`}
              title="Words"
              onClick={() => setWholeWord((v) => !v)}
            >
              W
            </button>
            <button
              className={`fl-log-find-toggle ${useRegex ? "active" : ""}`}
              title="Regex"
              onClick={() => setUseRegex((v) => !v)}
            >
              .*
            </button>
          </div>
          <span style={{ fontSize: 11.5, color: "var(--fl-fg-muted)", minWidth: 64 }}>
            {query ? (matches.length > 0 ? `${curIdx + 1}/${matches.length}` : "0 results") : ""}
          </span>
          <button
            className="fl-icon-btn"
            style={{ width: 24, height: 24, padding: 0 }}
            title="Previous Occurrence (⇧↵)"
            disabled={matches.length === 0}
            onClick={() => setActiveMatchIdx((i) => i - 1)}
          >
            ↑
          </button>
          <button
            className="fl-icon-btn"
            style={{ width: 24, height: 24, padding: 0 }}
            title="Next Occurrence (↵)"
            disabled={matches.length === 0}
            onClick={() => setActiveMatchIdx((i) => i + 1)}
          >
            ↓
          </button>
        </div>
      )}
      <div
        ref={viewerRef}
        className="fl-log-viewer"
        tabIndex={0}
        style={{
          fontSize: `calc(var(--openidea-font-code-size, 12px) + ${fontZoom}px)`,
          lineHeight: `calc(var(--openidea-font-code-line-height, 18px) + ${Math.round(fontZoom * 1.5)}px)`,
        }}
      >
        {lines.map((line, lineIdx) => {
          const lineMatches = matches.filter((m) => m.line === lineIdx);
          let content: React.ReactNode;
          if (lineMatches.length === 0) {
            content = highlightSegment(line, `l${lineIdx}`);
          } else {
            const parts: React.ReactNode[] = [];
            let pos = 0;
            lineMatches.forEach((m, mi) => {
              const mIdx = globalMatchCounter++;
              if (m.start > pos) {
                parts.push(...highlightSegment(line.slice(pos, m.start), `l${lineIdx}-p${mi}`));
              }
              parts.push(
                <mark key={`m-${lineIdx}-${mi}`} className={`fl-log-match ${mIdx === curIdx ? "current" : ""}`}>
                  {line.slice(m.start, m.end)}
                </mark>,
              );
              pos = m.end;
            });
            if (pos < line.length) {
              parts.push(...highlightSegment(line.slice(pos), `l${lineIdx}-end`));
            }
            content = parts;
          }
          return (
            <div
              key={lineIdx}
              data-log-line={lineIdx}
              className={`fl-log-line ${activeLineIdx === lineIdx ? "active" : ""}`}
              onClick={() => setActiveLineIdx(lineIdx)}
            >
              <span className="fl-log-ln">{lineIdx + 1}</span>
              <span className="fl-log-content">{content || " "}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function App() {
  const [snapshot, setSnapshot] = useState<ClusterSnapshot>({
    connected: false,
    error: null,
    current_context: "",
    contexts: [],
    cluster_catalog: [],
    current_namespace: "default",
    all_namespaces: false,
    selected_namespaces: ["default"],
    namespaces: ["default"],
    resources: [],
    events: [],
    helm_releases: [],
  });
  const [workspace, setWorkspace] = useState<WorkspaceManifest[]>([]);
  const [activeKind, setActiveKind] = useState<string>("Pod");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({
    favorites: true,
    workloads: true,
    storage: true,
    catalog: false,
  });
  const [sidebarWidth, setSidebarWidth] = useState<number>(210);
  const [clusterMenuOpen, setClusterMenuOpen] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null);
  const [checkedRows, setCheckedRows] = useState<Record<string, boolean>>({});
  const [bulkDeleteConfirmOpen, setBulkDeleteConfirmOpen] = useState<boolean>(false);
  const [bulkDeleteForce, setBulkDeleteForce] = useState<boolean>(false);
  const drawerResizeJustEndedRef = useRef<boolean>(false);
  const [sortCol, setSortCol] = useState<string>("name");
  const [sortAsc, setSortAsc] = useState<boolean>(true);
  const [colMenuOpen, setColMenuOpen] = useState<boolean>(false);

  const [layouts, setLayouts] = useState<Record<string, ColumnLayout>>({});
  const [resizePreview, setResizePreview] = useState<{ kind: string; id: string; width: number } | null>(null);
  const columnsButton = useRef<HTMLButtonElement>(null);

  // Slide-over Right Detail Drawer state
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [drawerWidth, setDrawerWidth] = useState<number>(560);
  const [drawerMode, setDrawerMode] = useState<"overview" | "yaml" | "logs" | "describe" | "shell">("overview");
  const [drawerJson, setDrawerJson] = useState<Record<string, any> | null>(null);
  const [drawerExtraPods, setDrawerExtraPods] = useState<ClusterResource[]>([]);
  const [drawerExtraResources, setDrawerExtraResources] = useState<ClusterResource[]>([]);
  const [drawerExtraParents, setDrawerExtraParents] = useState<ParentResourceInfo[]>([]);
  const [drawerExtraEvents, setDrawerExtraEvents] = useState<ClusterEvent[]>([]);
  const [drawerNodeDiskVolumes, setDrawerNodeDiskVolumes] = useState<NodeDiskVolume[]>([]);
  const [drawerNodeDiskReason, setDrawerNodeDiskReason] = useState<string>("");
  const [nodeMetricsMeta, setNodeMetricsMeta] = useState<{
    topUnavailable: boolean;
    nodesProxyForbidden: boolean;
    loading: boolean;
  }>({ topUnavailable: false, nodesProxyForbidden: false, loading: false });
  const snapshotContextRef = useRef<string>("");
  snapshotContextRef.current = snapshot.current_context;
  const drawerOpenRef = useRef<boolean>(false);
  drawerOpenRef.current = drawerOpen;
  const drawerPodUidRef = useRef<string>("");
  drawerPodUidRef.current =
    drawerOpen && drawerJson?.kind === "Pod" && typeof drawerJson?.metadata?.uid === "string"
      ? drawerJson.metadata.uid
      : "";
  const selectedRowKeyRef = useRef<string | null>(null);
  selectedRowKeyRef.current = selectedRowKey;
  const nodeMetricsInFlightRef = useRef<number>(0);
  const nodeMetricsForceRef = useRef<boolean>(false);
  const nodeMetricsRequestedRef = useRef<Map<string, number>>(new Map());
  const nodeTopRequestedAtRef = useRef<{ context: string; at: number }>({ context: "", at: 0 });
  const [nodeMetricsTrigger, setNodeMetricsTrigger] = useState<number>(0);
  const [selectedResourceFallback, setSelectedResourceFallback] = useState<ClusterResource | null>(null);
  const [drawerRawText, setDrawerRawText] = useState<string>("");
  const [yamlDraft, setYamlDraft] = useState<string>("");
  const [resourceMetricsHistory, setResourceMetricsHistory] = useState<ResourceHistoryState>({
    byScope: {},
    order: [],
  });
  const [metricsTimeWindow, setMetricsTimeWindow] = useState<MetricsTimeWindow>("5m");
  const [metricsDiskMode, setMetricsDiskMode] = useState<DiskCardMode>("fs");
  const [metricsIoMode, setMetricsIoMode] = useState<IoChartMode>("rate");
  const [metricsMemoryScale, setMetricsMemoryScale] = useState<MemoryScaleMode>("auto");
  const [metricsPaused, setMetricsPaused] = useState<boolean>(false);
  const [selectedChartVolume, setSelectedChartVolume] = useState<string>("all");
  const [drawerMetricsLoading, setDrawerMetricsLoading] = useState<boolean>(false);
  const drawerMetricsInFlightRef = useRef<number>(0);
  const [drawerMetricsTick, setDrawerMetricsTick] = useState<number>(0);
  const [logContainer, setLogContainer] = useState<string>("");
  const [logPrevious, setLogPrevious] = useState<boolean>(false);
  const [logContainerMenuOpen, setLogContainerMenuOpen] = useState<boolean>(false);
  const [shellContainerMenuOpen, setShellContainerMenuOpen] = useState<boolean>(false);
  const [rowActionMenu, setRowActionMenu] = useState<{
    res: ClusterResource;
    x: number;
    y: number;
    openUpward: boolean;
    submenu: "shell" | "logs" | null;
  } | null>(null);
  const [pfModal, setPfModal] = useState<{
    kind: string;
    namespace: string;
    name: string;
    port: string;
    address: string;
    localPort: string;
    https: boolean;
    openInBrowser: boolean;
  } | null>(null);

  // Searchable & virtualized Namespace Picker state
  const [nsMenuOpen, setNsMenuOpen] = useState<boolean>(false);
  const [nsSearch, setNsSearch] = useState<string>("");
  const [nsScrollTop, setNsScrollTop] = useState<number>(0);
  const nsListRef = useRef<HTMLDivElement>(null);
  const nsApplyTimerRef = useRef<number | null>(null);
  const pendingNsScopeRef = useRef<{ allNamespaces: boolean; selectedNamespaces: string[] } | null>(null);
  const inFlightNsSwitchRef = useRef<InFlightNamespaceSwitch | null>(null);

  // Cluster ground-truth search state when a category has unloaded server pages (`continue_token != ""`)
  const [remoteSearch, setRemoteSearch] = useState<RemoteSearchState | null>(null);
  const searchReqIdRef = useRef<number>(0);
  const searchTimerRef = useRef<number | null>(null);

  const selectedNamespaces = useMemo(() => resolveSelectedNamespaces(snapshot), [
    snapshot.all_namespaces,
    snapshot.selected_namespaces,
    snapshot.current_namespace,
  ]);
  const selectedNamespaceSet = useMemo(() => new Set(selectedNamespaces), [selectedNamespaces]);
  const selectedNsSignature = useMemo(
    () => computeNamespaceScopeSignature(snapshot.all_namespaces, selectedNamespaces),
    [snapshot.all_namespaces, selectedNamespaces],
  );
  const nsButtonDisplay = useMemo(
    () => formatNamespaceButtonLabel(snapshot.all_namespaces, selectedNamespaces),
    [snapshot.all_namespaces, selectedNamespaces],
  );

  // Progressive limit + continue streaming state (Freelens zero-button scroll UX)
  const pageSize = DEFAULT_BATCH_SIZE;
  const pageSizeRef = useRef<number>(pageSize);
  pageSizeRef.current = pageSize;
  const activeKindRef = useRef<string>(activeKind);
  activeKindRef.current = activeKind;
  const [pageLoading, setPageLoading] = useState<boolean>(false);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const autoLoadTokenInFlightRef = useRef<string>("");

  const [debuggerImage, setDebuggerImage] = useState<string>("dengliu/k8sdebugger:3cfd912");
  const [customHotbar, setCustomHotbar] = useState<string[] | null>(null);
  const [hotbarContextMenu, setHotbarContextMenu] = useState<{ name: string; x: number; y: number } | null>(null);
  const [hbDrag, setHbDrag] = useState<{ dragged: string; over: string; pos: "before" | "after" } | null>(null);
  const hbDragJustEndedRef = useRef<boolean>(false);
  const [csqTooltip, setCsqTooltip] = useState<{
    name: string;
    statusText: string;
    statusCls: string;
    startedAt?: string;
    finishedAt?: string;
    reason?: string;
    exitCode?: number | null;
    containerId?: string;
    x: number;
    y: number;
  } | null>(null);
  const [, setAgeTick] = useState<number>(0);

  const loadedLazyRef = useRef<Record<string, boolean>>({});
  const lastMcpNavIdRef = useRef<number>(0);
  const applyMcpNavigateRef = useRef<(m: Record<string, any>) => void>(() => {});
  const pollInFlightSinceRef = useRef<number>(0);
  const lastPollDurationMsRef = useRef<number>(0);
  const pollTickSeqRef = useRef<number>(0);
  const [pollTrigger, setPollTrigger] = useState<number>(0);
  const watchInFlightSinceRef = useRef<number>(0);
  const watchTickSeqRef = useRef<number>(0);
  const [watchTrigger, setWatchTrigger] = useState<number>(0);
  const [categoryWatching, setCategoryWatching] = useState<boolean>(false);
  const [drawerWatching, setDrawerWatching] = useState<boolean>(false);
  const tableContainerRef = useRef<HTMLDivElement>(null);
  const [tableScrollTop, setTableScrollTop] = useState<number>(0);
  const [tableViewportHeight, setTableViewportHeight] = useState<number>(640);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [moreOnRight, setMoreOnRight] = useState(false);

  function measureOverflow(el: HTMLElement) {
    setMoreOnRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  }

  // Throttled 15-second Age ticker so large clusters avoid re-reconciling every second
  useEffect(() => {
    const id = window.setInterval(() => {
      if (isPluginWindowActive(document)) {
        setAgeTick((t) => (t + 1) % 1_000_000);
      }
    }, 15000);
    return () => window.clearInterval(id);
  }, []);

  // Immediately resume watch draining / background polling when the OpenIDEA window regains focus
  useEffect(() => {
    const onFocus = () => {
      setWatchTrigger((n) => (n + 1) % 1_000_000);
      setPollTrigger((n) => (n + 1) % 1_000_000);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  useEffect(() => {
    const el = tableContainerRef.current;
    if (!el) return;
    const measure = () => {
      setTableViewportHeight(el.clientHeight || 640);
      setViewportWidth(el.clientWidth);
      measureOverflow(el);
    };
    el.scrollLeft = 0;
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [activeKind]);

  useEffect(() => {
    setTableScrollTop(0);
    if (tableContainerRef.current) {
      tableContainerRef.current.scrollTop = 0;
    }
  }, [activeKind, snapshot.current_context, selectedNsSignature, searchQuery]);

  // Support Cmd/Ctrl + =/-/0 font size zoom inside the Kubernetes plugin window
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const root = document.documentElement;
      const cur = Math.round((parseFloat(root.style.zoom || "1") || 1) * 100);
      if (e.key === "=" || e.key === "+" || e.code === "Equal" || e.code === "NumpadAdd") {
        e.preventDefault();
        const next = Math.min(200, cur + 8);
        root.style.zoom = next === 100 ? "" : (next / 100).toFixed(2);
      } else if (e.key === "-" || e.key === "_" || e.code === "Minus" || e.code === "NumpadSubtract") {
        e.preventDefault();
        const next = Math.max(60, cur - 8);
        root.style.zoom = next === 100 ? "" : (next / 100).toFixed(2);
      } else if (e.key === "0" || e.code === "Digit0" || e.code === "Numpad0") {
        e.preventDefault();
        root.style.zoom = "";
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const activeCategoryWatchEligible = Boolean(snapshot.page_info?.[activeKind]?.watch_supported);

  // Stop the single-object Drawer watch stream immediately when the Drawer closes
  useEffect(() => {
    if (!drawerOpen) {
      setDrawerWatching(false);
      setBanner((prev) => resolveBannerOnDrawerClose(prev));
      sendToBackend({ op: "stop-drawer-watch" });
    }
  }, [drawerOpen]);

  // Fast 600ms non-overlapping watch-delta drainer whenever either:
  //   1) the active category is watch-eligible (`totalItems <= 1,000`), OR
  //   2) the Right Detail Drawer is open on a specific resource (`fieldSelector=metadata.name=...`)
  useEffect(() => {
    if (!snapshot.connected || activeKind === "ClusterCatalog" || activeKind === "Workspace") {
      setCategoryWatching(false);
      return;
    }
    const hasDrawerTarget = Boolean(drawerOpen && selectedRowKey);
    if (!activeCategoryWatchEligible && !hasDrawerTarget) {
      setCategoryWatching(false);
      return;
    }
    const id = window.setTimeout(() => {
      const now = Date.now();
      if (watchInFlightSinceRef.current > 0 && now - watchInFlightSinceRef.current < 5000) {
        setWatchTrigger((n) => (n + 1) % 1_000_000);
        return;
      }
      if (isPluginWindowActive(document)) {
        let inspectKind: string | null = null;
        let inspectNs: string | null = null;
        let inspectName: string | null = null;
        if (drawerOpen && selectedRowKey) {
          const colonIdx = selectedRowKey.indexOf(":");
          const slashIdx = selectedRowKey.indexOf("/", colonIdx + 1);
          if (colonIdx > 0 && slashIdx > colonIdx) {
            inspectKind = selectedRowKey.slice(0, colonIdx);
            inspectNs = selectedRowKey.slice(colonIdx + 1, slashIdx);
            inspectName = selectedRowKey.slice(slashIdx + 1);
          }
        }
        watchInFlightSinceRef.current = now;
        const seq = ++watchTickSeqRef.current;
        const refreshMetrics = activeKind === "Pod" && activeCategoryWatchEligible && seq % 15 === 0;
        sendToBackend({
          op: "poll-watch",
          category: activeKind,
          inspectKind,
          inspectNs,
          inspectName,
          refreshMetrics,
        });
      } else {
        setWatchTrigger((n) => (n + 1) % 1_000_000);
      }
    }, 600);
    return () => window.clearTimeout(id);
  }, [
    snapshot.connected,
    snapshot.current_context,
    selectedNsSignature,
    activeKind,
    activeCategoryWatchEligible,
    drawerOpen,
    selectedRowKey,
    watchTrigger,
  ]);

  // Non-overlapping adaptive background category poll for large (`> 1,000` item) paginated scopes
  // or categories that do not use REST watch (`HelmRelease`, `CustomResourceDefinition`, Overviews).
  useEffect(() => {
    if (
      !snapshot.connected ||
      activeKind === "ClusterCatalog" ||
      activeKind === "Workspace" ||
      activeCategoryWatchEligible
    ) {
      return;
    }
    const itemCount = (snapshot.resources || []).length;
    const delay = computePollDelayMs(lastPollDurationMsRef.current, itemCount);
    const id = window.setTimeout(() => {
      const now = Date.now();
      const inFlightElapsed = now - pollInFlightSinceRef.current;
      if (pollInFlightSinceRef.current > 0 && inFlightElapsed < 15000) {
        setPollTrigger((n) => (n + 1) % 1_000_000);
        return;
      }
      if (isPluginWindowActive(document)) {
        let inspectKind: string | null = null;
        let inspectNs: string | null = null;
        let inspectName: string | null = null;
        if (drawerOpen && selectedRowKey && !drawerWatching) {
          const colonIdx = selectedRowKey.indexOf(":");
          const slashIdx = selectedRowKey.indexOf("/", colonIdx + 1);
          if (colonIdx > 0 && slashIdx > colonIdx) {
            inspectKind = selectedRowKey.slice(0, colonIdx);
            inspectNs = selectedRowKey.slice(colonIdx + 1, slashIdx);
            inspectName = selectedRowKey.slice(slashIdx + 1);
          }
        }
        pollInFlightSinceRef.current = now;
        const seq = ++pollTickSeqRef.current;
        const includeMetrics = itemCount < 400 || seq % 2 === 0;
        sendToBackend({
          op: "poll-category",
          category: activeKind,
          inspectKind,
          inspectNs,
          inspectName,
          includeMetrics,
        });
      } else {
        setPollTrigger((n) => (n + 1) % 1_000_000);
      }
    }, delay);
    return () => window.clearTimeout(id);
  }, [
    snapshot.connected,
    snapshot.current_context,
    selectedNsSignature,
    snapshot.resources.length,
    activeKind,
    activeCategoryWatchEligible,
    drawerOpen,
    drawerWatching,
    selectedRowKey,
    pollTrigger,
  ]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.openidea) return;
    window.openidea.onMessage((raw: string) => {
      try {
        const m = JSON.parse(raw);
        if (m.op === "column-layouts") {
          setLayouts(prev => ({ ...m.layouts, ...prev }));
          return;
        }
        if (m.op === "mcp-navigate") {
          applyMcpNavigateRef.current(m);
          return;
        }
        if (m.op === "pty-data" || m.op === "pty-exit" || m.op === "pty-error") {
          dispatchPtyEvent(m);
          return;
        }
        if (m.op === "log-error" || m.op === "content-tab-error") {
          setBanner({ text: String(m.error || "Editor tab error"), isError: true, sticky: true, source: "editor-tab" });
          return;
        }
        if (m.op === "resource-yaml-ready") {
          const yKind = typeof m.kind === "string" ? m.kind : "";
          const yNs = typeof m.namespace === "string" ? m.namespace : "";
          const yName = typeof m.name === "string" ? m.name : "";
          setBanner((prev) =>
            yKind && yName
              ? resolveBannerOnResourceLoaded(prev, yKind, yNs, yName)
              : prev?.isError && prev?.sticky
                ? prev
                : null,
          );
          sendToBackend({
            op: "open-content-tab",
            key: m.key,
            title: m.title,
            fileName: m.fileName || "resource.yaml",
            language: "yaml",
            content: typeof m.content === "string" ? m.content : "",
            readOnly: false,
            actions: [
              { id: "reload", label: "Reload", icon: "rerun" },
              { id: "diff", label: "Diff", icon: "diff" },
              { id: "save", label: "Save & Apply", icon: "green-checkmark", primary: true, save: true },
            ],
          });
          return;
        }
        if (m.op === "resource-metrics-sample") {
          const msgCtx = typeof m.context === "string" ? m.context : "";
          if (msgCtx && snapshotContextRef.current && msgCtx !== snapshotContextRef.current) {
            return;
          }
          const sample = m.sample as ResourceMetricsSample | undefined;
          const sKind = typeof m.kind === "string" ? m.kind : "";
          const sNs = typeof m.namespace === "string" ? m.namespace : "";
          const sName = typeof m.name === "string" ? m.name : "";
          const isCurrentDrawer = selectedRowKeyRef.current === `${sKind}:${sNs}/${sName}`;
          if (isCurrentDrawer) {
            drawerMetricsInFlightRef.current = 0;
            setDrawerMetricsLoading(false);
          }
          if (sample && sKind && sName) {
            const scope = resourceMetricsScope(msgCtx || snapshotContextRef.current, sKind, sNs, sName);
            const expectedUid = isCurrentDrawer && sKind === "Pod" ? drawerPodUidRef.current : undefined;
            setResourceMetricsHistory((prev) => pushResourceMetricsSample(prev, scope, sample, expectedUid));
            if (isCurrentDrawer && sKind === "Node" && Array.isArray(sample.disk_volumes) && sample.disk_volumes.length > 0) {
              setDrawerNodeDiskVolumes(sample.disk_volumes);
              setDrawerNodeDiskReason("");
            }
          }
          return;
        }
        if (m.op === "node-metrics") {
          const msgCtx = typeof m.context === "string" ? m.context : "";
          if (msgCtx && snapshotContextRef.current && msgCtx !== snapshotContextRef.current) {
            return;
          }
          const patches: NodeMetricPatch[] = Array.isArray(m.nodes) ? m.nodes : [];
          const now = Date.now();
          if (msgCtx) {
            for (const p of patches) {
              if (p && p.name && (p.disk_volumes !== undefined || p.disk_reason !== undefined)) {
                nodeMetricsRequestedRef.current.set(`${msgCtx}|${p.name}`, now);
              }
            }
          }
          if (patches.length > 0) {
            setSnapshot((prev) => {
              const nextResources = applyNodeMetricsPatchesToResources(prev.resources || [], patches);
              return nextResources === prev.resources ? prev : { ...prev, resources: nextResources };
            });
            setRemoteSearch((prev) => {
              if (!prev || prev.category !== "Node") return prev;
              const nextResources = applyNodeMetricsPatchesToResources(prev.resources || [], patches);
              return nextResources === prev.resources ? prev : { ...prev, resources: nextResources };
            });
          }
          const isDone = m.done === true;
          const hasMore = Boolean(m.hasMore);
          setNodeMetricsMeta((prev) => ({
            topUnavailable: typeof m.topUnavailable === "boolean" ? m.topUnavailable : prev.topUnavailable,
            nodesProxyForbidden:
              typeof m.nodesProxyForbidden === "boolean" ? m.nodesProxyForbidden : prev.nodesProxyForbidden,
            loading: isDone ? hasMore : prev.loading,
          }));
          if (isDone) {
            nodeMetricsInFlightRef.current = 0;
            if (hasMore && isPluginWindowActive(document)) {
              window.setTimeout(() => {
                setNodeMetricsTrigger((n) => (n + 1) % 1_000_000);
              }, 80);
            }
          }
          return;
        }
        if (m.op === "watch-delta") {
          watchInFlightSinceRef.current = 0;
          const msgCtx = typeof m.context === "string" ? m.context : "";
          if (msgCtx && snapshotContextRef.current && msgCtx !== snapshotContextRef.current) {
            setWatchTrigger((n) => (n + 1) % 1_000_000);
            return;
          }
          setCategoryWatching(Boolean(m.categoryWatching));
          setDrawerWatching(Boolean(m.drawerWatching));
          setSnapshot((prev) => applyWatchDeltaToSnapshot(prev, m));
          if (m.drawerResource && typeof m.drawerResource.json === "string") {
            const dk = typeof m.drawerResource.kind === "string" ? m.drawerResource.kind : "";
            const dns = typeof m.drawerResource.namespace === "string" ? m.drawerResource.namespace : "";
            const dname = typeof m.drawerResource.name === "string" ? m.drawerResource.name : "";
            const curKey = selectedRowKeyRef.current;
            const matchesDrawer =
              !dk || !dname || !curKey || curKey === `${dk}:${dns}/${dname}` || curKey === `${dk}:/${dname}`;
            if (matchesDrawer) {
              try {
                const parsedDrawer = JSON.parse(m.drawerResource.json);
                setDrawerJson(parsedDrawer);
                const nextUid = typeof parsedDrawer?.metadata?.uid === "string" ? parsedDrawer.metadata.uid : "";
                if (dk === "Pod") {
                  drawerPodUidRef.current = nextUid;
                }
                if (dk && dname) {
                  if (nextUid) {
                    const scope = resourceMetricsScope(msgCtx || snapshotContextRef.current, dk, dns, dname);
                    setResourceMetricsHistory((prev) => reconcileResourceMetricsUid(prev, scope, nextUid));
                  }
                  setBanner((prev) => resolveBannerOnResourceLoaded(prev, dk, dns, dname));
                }
              } catch {
                // ignore malformed json
              }
            }
          }
          if (m.drawerDeleted) {
            const delKey = `${m.drawerDeleted.kind}:${m.drawerDeleted.namespace || ""}/${m.drawerDeleted.name}`;
            setSelectedRowKey((cur) => {
              if (cur === delKey) {
                drawerOpenRef.current = false;
                selectedRowKeyRef.current = null;
                setDrawerOpen(false);
                return null;
              }
              return cur;
            });
          }
          setWatchTrigger((n) => (n + 1) % 1_000_000);
          return;
        }
        if (m.op === "state") {
          pollInFlightSinceRef.current = 0;
          watchInFlightSinceRef.current = 0;
          if (typeof m.pollDurationMs === "number" && Number.isFinite(m.pollDurationMs)) {
            lastPollDurationMsRef.current = m.pollDurationMs;
          }
          if (m.pollCompleted) {
            setPollTrigger((n) => (n + 1) % 1_000_000);
          }
          if (typeof m.debuggerImage === "string" && m.debuggerImage.trim()) {
            setDebuggerImage(m.debuggerImage.trim());
          }
          if (Array.isArray(m.hotbarItems)) {
            setCustomHotbar((prev) => (prev === null ? m.hotbarItems : prev));
          }
          if (Array.isArray(m.workspace)) {
            setWorkspace(m.workspace);
          }

          const verdict = classifyIncomingNamespaceSnapshot(
            m.snapshot,
            Boolean(m.pollCompleted),
            inFlightNsSwitchRef.current,
            pendingNsScopeRef.current !== null,
            Date.now(),
          );
          if (verdict === "stale") {
            // Preserve the user's optimistic namespace selection and pruned rows while ignoring
            // out-of-date background polls or snapshots from the previous namespace scope.
            setSnapshot((prev) => {
              const inc: ClusterSnapshot | undefined = m.snapshot;
              if (!inc || inc.current_context !== prev.current_context) return prev;
              return {
                ...prev,
                cluster_catalog:
                  inc.cluster_catalog && inc.cluster_catalog.length > 0
                    ? inc.cluster_catalog
                    : prev.cluster_catalog,
                contexts: inc.contexts && inc.contexts.length > 0 ? inc.contexts : prev.contexts,
                namespaces:
                  inc.namespaces && inc.namespaces.length > prev.namespaces.length
                    ? inc.namespaces
                    : prev.namespaces,
              };
            });
            return;
          }
          if (verdict === "accept_and_clear_guard") {
            inFlightNsSwitchRef.current = null;
          }

          setPageLoading(false);
          setLoadingMore(false);
          autoLoadTokenInFlightRef.current = "";
          setSnapshot((prev) => {
            const next: ClusterSnapshot = m.snapshot || prev;
            if ((!next.cluster_catalog || next.cluster_catalog.length === 0) && prev.cluster_catalog.length > 0) {
              next.cluster_catalog = prev.cluster_catalog;
            }
            if ((!next.contexts || next.contexts.length === 0) && prev.contexts.length > 0) {
              next.contexts = prev.contexts;
            }
            if (
              next.current_context === prev.current_context &&
              (!next.namespaces || next.namespaces.length <= 3) &&
              prev.namespaces.length > 3
            ) {
              next.namespaces = prev.namespaces;
            }
            return { ...next };
          });
          setBanner((prev) => resolveBannerOnState(prev, m.snapshot?.error));
          if (m.needsBackgroundSync) {
            const curCtx = m.snapshot?.current_context || "";
            sendToBackend({ op: "sync-cluster", context: curCtx });
          } else if (m.needsClusterFetch) {
            sendToBackend({ op: "load-category", category: "Pod", limit: pageSizeRef.current });
          }
        } else if (m.op === "search-results") {
          const replyReqId = Number(m.requestId) || 0;
          if (replyReqId !== searchReqIdRef.current) {
            return;
          }
          setRemoteSearch((prev) => {
            if (!prev || prev.requestId !== replyReqId) return prev;
            return {
              ...prev,
              loading: false,
              resources: Array.isArray(m.resources) ? m.resources : [],
              events: Array.isArray(m.events) ? m.events : [],
              totalMatches: typeof m.totalMatches === "number" ? m.totalMatches : 0,
              scannedTotal: typeof m.scannedTotal === "number" ? m.scannedTotal : 0,
              truncated: Boolean(m.truncated),
              error: typeof m.error === "string" && m.error ? m.error : null,
            };
          });
          if (tableContainerRef.current) {
            tableContainerRef.current.scrollTop = 0;
          }
          setTableScrollTop(0);
        } else if (m.op === "resource-json") {
          const msgCtx = typeof m.context === "string" ? m.context : "";
          if (msgCtx && snapshotContextRef.current && msgCtx !== snapshotContextRef.current) {
            return;
          }
          const msgKind = typeof m.kind === "string" ? m.kind : "";
          const msgNs = typeof m.namespace === "string" ? m.namespace : "";
          const reqNs = typeof m.requestedNamespace === "string" ? m.requestedNamespace : msgNs;
          const msgName = typeof m.name === "string" ? m.name : "";
          const curKey = selectedRowKeyRef.current;
          const exactMatch = curKey === `${msgKind}:${msgNs}/${msgName}`;
          const resolvedNsMatch = Boolean(msgNs && curKey === `${msgKind}:${reqNs}/${msgName}`);
          const emptyNsMatch = Boolean(msgNs && curKey === `${msgKind}:/${msgName}`);
          if (msgKind && msgName && curKey && !exactMatch && !resolvedNsMatch && !emptyNsMatch) {
            return;
          }
          setDrawerWatching(Boolean(m.drawerWatching));
          let parsedJson: Record<string, any> | null = null;
          try {
            parsedJson = JSON.parse(m.json);
          } catch {
            parsedJson = null;
          }
          setDrawerJson(parsedJson);
          const resolvedNs = msgNs || String(parsedJson?.metadata?.namespace || "");
          const nextUid = typeof parsedJson?.metadata?.uid === "string" ? parsedJson.metadata.uid : "";
          if (msgKind === "Pod") {
            drawerPodUidRef.current = nextUid;
          }
          if (msgKind && msgName) {
            if (nextUid) {
              const scope = resourceMetricsScope(msgCtx || snapshotContextRef.current, msgKind, resolvedNs, msgName);
              setResourceMetricsHistory((prev) => reconcileResourceMetricsUid(prev, scope, nextUid));
            }
            setBanner((prev) => resolveBannerOnResourceLoaded(prev, msgKind, resolvedNs, msgName, reqNs));
          }
          if (resolvedNs && !exactMatch && (resolvedNsMatch || emptyNsMatch)) {
            const nextKey = `${msgKind}:${resolvedNs}/${msgName}`;
            selectedRowKeyRef.current = nextKey;
            setSelectedRowKey(nextKey);
            const firstOwner = Array.isArray(parsedJson?.metadata?.ownerReferences)
              ? parsedJson.metadata.ownerReferences[0]
              : null;
            const ownerKind = typeof firstOwner?.kind === "string" ? firstOwner.kind : "";
            const ownerName = typeof firstOwner?.name === "string" ? firstOwner.name : "";
            setSelectedResourceFallback((prev) =>
              prev && prev.kind === msgKind && prev.name === msgName
                ? {
                    ...prev,
                    namespace: resolvedNs,
                    controlled_by_kind: prev.controlled_by_kind || ownerKind,
                    controlled_by_name: prev.controlled_by_name || ownerName,
                  }
                : prev,
            );
            setRemoteSearch((prev) => {
              if (!prev || prev.category !== msgKind) return prev;
              let patched = false;
              const nextResources = prev.resources.map((r) => {
                if (r.kind === msgKind && r.name === msgName && !r.namespace) {
                  patched = true;
                  return {
                    ...r,
                    namespace: resolvedNs,
                    controlled_by_kind: r.controlled_by_kind || ownerKind,
                    controlled_by_name: r.controlled_by_name || ownerName,
                  };
                }
                return r;
              });
              return patched ? { ...prev, resources: nextResources } : prev;
            });
          }
        } else if (m.op === "resource-extras") {
          const msgCtx = typeof m.context === "string" ? m.context : "";
          if (msgCtx && snapshotContextRef.current && msgCtx !== snapshotContextRef.current) {
            return;
          }
          const eKind = typeof m.kind === "string" ? m.kind : "";
          const eNs = typeof m.namespace === "string" ? m.namespace : "";
          const eName = typeof m.name === "string" ? m.name : "";
          const curKey = selectedRowKeyRef.current;
          if (eKind && eName && curKey && curKey !== `${eKind}:${eNs}/${eName}` && curKey !== `${eKind}:/${eName}`) {
            return;
          }
          setDrawerExtraPods(Array.isArray(m.relatedPods) ? m.relatedPods : []);
          setDrawerExtraResources(Array.isArray(m.relatedResources) ? m.relatedResources : []);
          setDrawerExtraParents(Array.isArray(m.parentResources) ? m.parentResources : []);
          setDrawerExtraEvents(Array.isArray(m.events) ? m.events : []);
          setDrawerNodeDiskVolumes(Array.isArray(m.nodeDiskVolumes) ? m.nodeDiskVolumes : []);
          setDrawerNodeDiskReason(typeof m.nodeDiskReason === "string" ? m.nodeDiskReason : "");
        } else if (m.op === "detail") {
          const text = m.text || "";
          setDrawerRawText(text);
          setYamlDraft(text);
          setBanner((prev) =>
            resolveBannerOnDetailMessage(
              prev,
              m,
              snapshotContextRef.current,
              drawerOpenRef.current,
              selectedRowKeyRef.current,
            ),
          );
        }
      } catch {
        // ignore malformed message
      }
    });
    sendToBackend({ op: "get-column-layouts" });
    sendToBackend({ op: "init", limit: pageSizeRef.current });
  }, []);

  const catalogList: ClusterContextInfo[] = useMemo(() => {
    if (snapshot.cluster_catalog && snapshot.cluster_catalog.length > 0) {
      return snapshot.cluster_catalog;
    }
    return (snapshot.contexts || []).map((name) => ({
      name,
      cluster: name,
      server: "",
      user: "",
      namespace: "default",
      source: "~/.kube/config",
      short_name: shortBadge(name),
      version: "",
      distro: "",
      nodes: null,
      last_seen: "",
      hotbar_pinned: false,
      hotbar_order: null,
    }));
  }, [snapshot.cluster_catalog, snapshot.contexts]);

  const defaultHotbarNames: string[] = useMemo(() => {
    const pinned = catalogList
      .filter((c) => c.hotbar_pinned)
      .slice()
      .sort((a, b) => (a.hotbar_order ?? 999) - (b.hotbar_order ?? 999));
    return (pinned.length > 0 ? pinned : catalogList.slice(0, 6)).map((c) => c.name);
  }, [catalogList]);

  const activeHotbarNames: string[] = useMemo(() => {
    return customHotbar !== null ? customHotbar : defaultHotbarNames;
  }, [customHotbar, defaultHotbarNames]);

  const hotbarItems: ClusterContextInfo[] = useMemo(() => {
    const byName = new Map(catalogList.map((c) => [c.name, c]));
    return activeHotbarNames
      .map((name) => byName.get(name))
      .filter((c): c is ClusterContextInfo => Boolean(c));
  }, [catalogList, activeHotbarNames]);

  function updateHotbarNames(nextNames: string[]) {
    const deduped = Array.from(new Set(nextNames));
    setCustomHotbar(deduped);
    sendToBackend({ op: "set-hotbar", items: deduped });
  }

  function addClusterToHotbar(name: string) {
    if (activeHotbarNames.includes(name)) return;
    updateHotbarNames([...activeHotbarNames, name]);
  }

  function removeClusterFromHotbar(name: string) {
    updateHotbarNames(activeHotbarNames.filter((n) => n !== name));
  }

  function toggleClusterOnHotbar(name: string) {
    if (activeHotbarNames.includes(name)) {
      removeClusterFromHotbar(name);
    } else {
      addClusterToHotbar(name);
    }
  }

  function reorderHotbarCluster(dragged: string, target: string, pos: "before" | "after") {
    if (!dragged || !target || dragged === target) return;
    const next = activeHotbarNames.filter((n) => n !== dragged);
    const idx = next.indexOf(target);
    if (idx < 0) return;
    const insertAt = pos === "before" ? idx : idx + 1;
    next.splice(insertAt, 0, dragged);
    updateHotbarNames(next);
  }

  function startHotbarMouseDrag(e: React.MouseEvent, name: string) {
    if (e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    let dragging = false;
    let latestOver = name;
    let latestPos: "before" | "after" = "after";

    const onMove = (ev: MouseEvent) => {
      if (!dragging && Math.abs(ev.clientY - startY) >= 5) {
        dragging = true;
      }
      if (!dragging) return;
      const nodes = Array.from(document.querySelectorAll<HTMLElement>("[data-hotbar-name]"));
      let bestNode: HTMLElement | null = null;
      let bestDist = Infinity;
      for (const el of nodes) {
        const r = el.getBoundingClientRect();
        const mid = r.top + r.height / 2;
        const dist = Math.abs(ev.clientY - mid);
        if (dist < bestDist) {
          bestDist = dist;
          bestNode = el;
        }
      }
      if (bestNode) {
        const overName = bestNode.getAttribute("data-hotbar-name") || name;
        const r = bestNode.getBoundingClientRect();
        const pos: "before" | "after" = ev.clientY < r.top + r.height / 2 ? "before" : "after";
        latestOver = overName;
        latestPos = pos;
        setHbDrag({ dragged: name, over: overName, pos });
      }
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (dragging) {
        hbDragJustEndedRef.current = true;
        setTimeout(() => {
          hbDragJustEndedRef.current = false;
        }, 50);
        setHbDrag(null);
        reorderHotbarCluster(name, latestOver, latestPos);
      }
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  const activeClusterInfo = useMemo(() => {
    return (
      catalogList.find((c) => c.name === snapshot.current_context) || {
        name: snapshot.current_context || "default",
        short_name: shortBadge(snapshot.current_context || "K8S"),
      }
    );
  }, [catalogList, snapshot.current_context]);

  function handleSwitchContext(chosen: string, targetKind?: string) {
    const entry = catalogList.find((c) => c.name === chosen);
    const defaultNs = (entry && entry.namespace) || "default";
    const nextKind = targetKind || (activeKind === "ClusterCatalog" ? "Pod" : activeKind);
    loadedLazyRef.current = {};
    autoLoadTokenInFlightRef.current = "";
    setLoadingMore(false);
    setPageLoading(true);
    setClusterMenuOpen(false);
    setSelectedRowKey(null);
    setCheckedRows({});
    setBulkDeleteConfirmOpen(false);
    setDrawerOpen(false);
    setDrawerJson(null);
    setDrawerNodeDiskVolumes([]);
    setDrawerNodeDiskReason("");
    setSelectedChartVolume("all");
    drawerMetricsInFlightRef.current = 0;
    setDrawerMetricsLoading(false);
    nodeMetricsInFlightRef.current = 0;
    nodeMetricsForceRef.current = false;
    nodeMetricsRequestedRef.current.clear();
    nodeTopRequestedAtRef.current = { context: "", at: 0 };
    setNodeMetricsMeta({ topUnavailable: false, nodesProxyForbidden: false, loading: false });
    setActiveKind(nextKind);
    snapshotContextRef.current = chosen;
    setSnapshot((prev) => ({
      ...prev,
      current_context: chosen,
      current_namespace: defaultNs,
      all_namespaces: false,
      selected_namespaces: [defaultNs],
      error: null,
      resources: [],
      events: [],
      helm_releases: [],
      page_info: {},
      overview_counts: {},
      namespaces: Array.from(new Set([defaultNs, "default", "kube-system"])),
    }));
    setBanner({ text: `Connecting to ${chosen} (${defaultNs})…`, isError: false });
    inFlightNsSwitchRef.current = null;
    pendingNsScopeRef.current = null;
    sendToBackend({ op: "set-context", context: chosen, category: nextKind, limit: pageSize });
  }

  function handleSelectKind(nextKind: string) {
    setActiveKind(nextKind);
    setSortCol(nextKind === "CustomResourceDefinition" ? "crd_resource" : nextKind === "Event" ? "age" : "name");
    setSortAsc(true);
    setSelectedRowKey(null);
    setCheckedRows({});
    setBulkDeleteConfirmOpen(false);
    setDrawerOpen(false);
    setColMenuOpen(false);
    autoLoadTokenInFlightRef.current = "";
    setLoadingMore(false);
    // Ensure parent group is expanded
    const parentGroup = SIDEBAR_TREE.find((g) => g.items?.some((i) => i.kind === nextKind));
    if (parentGroup) {
      setExpandedGroups((prev) => ({ ...prev, [parentGroup.id]: true }));
    }
    if (nextKind !== "ClusterCatalog") {
      const hasAny =
        nextKind === "Event"
          ? (snapshot.events || []).length > 0
          : (snapshot.resources || []).some((r) => r.kind === nextKind);
      if (!hasAny && nextKind !== "Workspace" && nextKind !== "ClusterOverview" && nextKind !== "WorkloadsOverview") {
        setBanner({ text: `Loading ${nextKind}…`, isError: false });
      } else {
        setBanner((prev) => (prev?.source === "resource" ? null : prev));
      }
      setPageLoading(true);
      loadedLazyRef.current[nextKind] = true;
      sendToBackend({ op: "load-category", category: nextKind, limit: pageSize, pageIndex: 1 });
    }
  }

  function sendNamespaceScopeToBackend(scope: { allNamespaces: boolean; selectedNamespaces: string[] }) {
    const cat = activeKindRef.current;
    const lim = pageSizeRef.current;
    if (scope.allNamespaces || scope.selectedNamespaces.length === 0) {
      setBanner({ text: "Querying all namespaces…", isError: false });
      sendToBackend({ op: "set-all-namespaces", all: true, category: cat, limit: lim });
    } else if (scope.selectedNamespaces.length === 1) {
      const single = scope.selectedNamespaces[0];
      setBanner({ text: `Switching namespace to ${single}…`, isError: false });
      sendToBackend({ op: "set-namespace", namespace: single, category: cat, limit: lim });
    } else {
      setBanner({
        text: `Querying ${scope.selectedNamespaces.length} namespaces (${scope.selectedNamespaces.slice(0, 3).join(", ")}${scope.selectedNamespaces.length > 3 ? ", …" : ""})…`,
        isError: false,
      });
      sendToBackend({
        op: "set-namespaces",
        namespaces: scope.selectedNamespaces,
        category: cat,
        limit: lim,
      });
    }
  }

  function flushPendingNamespaceScope() {
    if (nsApplyTimerRef.current !== null) {
      window.clearTimeout(nsApplyTimerRef.current);
      nsApplyTimerRef.current = null;
    }
    const pending = pendingNsScopeRef.current;
    if (pending) {
      pendingNsScopeRef.current = null;
      inFlightNsSwitchRef.current = {
        context: snapshot.current_context,
        signature: computeNamespaceScopeSignature(pending.allNamespaces, pending.selectedNamespaces),
        sentAt: Date.now(),
      };
      sendNamespaceScopeToBackend(pending);
    }
  }

  useEffect(() => {
    if (!nsMenuOpen) {
      flushPendingNamespaceScope();
    }
  }, [nsMenuOpen]);

  useEffect(() => {
    return () => {
      if (nsApplyTimerRef.current !== null) {
        window.clearTimeout(nsApplyTimerRef.current);
      }
    };
  }, []);

  function applyNamespaceScopeOptimistically(
    nextScope: { allNamespaces: boolean; selectedNamespaces: string[] },
    immediate: boolean,
  ) {
    loadedLazyRef.current = {};
    autoLoadTokenInFlightRef.current = "";
    setLoadingMore(false);
    setPageLoading(true);
    setSelectedRowKey(null);
    setCheckedRows({});
    setBulkDeleteConfirmOpen(false);
    setDrawerOpen(false);
    resetScrollToTop();
    inFlightNsSwitchRef.current = {
      context: snapshot.current_context,
      signature: computeNamespaceScopeSignature(nextScope.allNamespaces, nextScope.selectedNamespaces),
      sentAt: Date.now(),
    };
    setSnapshot((prev) => pruneSnapshotToNamespaceScope(prev, nextScope));
    if (nsApplyTimerRef.current !== null) {
      window.clearTimeout(nsApplyTimerRef.current);
      nsApplyTimerRef.current = null;
    }
    if (immediate) {
      pendingNsScopeRef.current = null;
      sendNamespaceScopeToBackend(nextScope);
    } else {
      pendingNsScopeRef.current = nextScope;
      nsApplyTimerRef.current = window.setTimeout(() => {
        nsApplyTimerRef.current = null;
        const pending = pendingNsScopeRef.current;
        if (pending) {
          pendingNsScopeRef.current = null;
          inFlightNsSwitchRef.current = {
            context: snapshot.current_context,
            signature: computeNamespaceScopeSignature(pending.allNamespaces, pending.selectedNamespaces),
            sentAt: Date.now(),
          };
          sendNamespaceScopeToBackend(pending);
        }
      }, 180);
    }
  }

  function handleSelectNamespace(val: string) {
    if (val === "__ALL__") {
      applyNamespaceScopeOptimistically({ allNamespaces: true, selectedNamespaces: [] }, true);
    } else {
      applyNamespaceScopeOptimistically({ allNamespaces: false, selectedNamespaces: [val] }, true);
    }
  }

  function handleToggleNamespace(ns: string) {
    const nextScope = toggleNamespaceInSelection(selectedNamespaces, snapshot.all_namespaces, ns);
    applyNamespaceScopeOptimistically(nextScope, false);
  }

  function resetScrollToTop() {
    setTableScrollTop(0);
    if (tableContainerRef.current) {
      tableContainerRef.current.scrollTop = 0;
    }
  }

  function requestNextStreamBatch(mode: "append" | "replace" = "append") {
    const pi = snapshot.page_info?.[activeKind];
    if (!pi || !pi.continue_token) return;
    if (autoLoadTokenInFlightRef.current === pi.continue_token) return;
    autoLoadTokenInFlightRef.current = pi.continue_token;
    if (mode === "replace") {
      setPageLoading(true);
      resetScrollToTop();
    } else {
      setLoadingMore(true);
    }
    sendToBackend({
      op: "load-category",
      category: activeKind,
      limit: pageSize,
      continueToken: pi.continue_token,
      pageMode: mode,
      pageIndex: Math.max(1, pi.page_index || 1) + 1,
    });
  }

  function startSidebarResize(e: React.MouseEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    const onMove = (ev: MouseEvent) => {
      setSidebarWidth(Math.min(360, Math.max(150, startW + (ev.clientX - startX))));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  function startDrawerResize(e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = drawerWidth;
    const onMove = (ev: MouseEvent) => {
      setDrawerWidth(Math.min(920, Math.max(340, startW - (ev.clientX - startX))));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      drawerResizeJustEndedRef.current = true;
      window.setTimeout(() => {
        drawerResizeJustEndedRef.current = false;
      }, 60);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  const activePageInfo: CategoryPageInfo | undefined = snapshot.page_info?.[activeKind];
  const currentScopeKey = `${snapshot.current_context}|${selectedNsSignature}`;

  const knownNamespacesLower = useMemo(() => {
    const set = new Set<string>();
    for (const ns of snapshot.namespaces || []) {
      if (ns) set.add(ns.toLowerCase());
    }
    if (snapshot.current_namespace) set.add(snapshot.current_namespace.toLowerCase());
    for (const ns of snapshot.selected_namespaces || []) {
      if (ns) set.add(ns.toLowerCase());
    }
    return set;
  }, [snapshot.namespaces, snapshot.current_namespace, snapshot.selected_namespaces]);

  const activeRemoteSearch: RemoteSearchState | null = useMemo(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed || !remoteSearch) return null;
    if (
      remoteSearch.category !== activeKind ||
      remoteSearch.query !== trimmed ||
      remoteSearch.scopeKey !== currentScopeKey
    ) {
      return null;
    }
    return remoteSearch;
  }, [remoteSearch, searchQuery, activeKind, currentScopeKey]);

  function triggerGroundTruthSearch(rawQuery: string, immediate: boolean) {
    const trimmed = rawQuery.trim();
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    if (!trimmed) {
      searchReqIdRef.current += 1;
      setRemoteSearch(null);
      return;
    }
    const reqId = ++searchReqIdRef.current;
    setRemoteSearch({
      requestId: reqId,
      category: activeKind,
      query: trimmed,
      scopeKey: currentScopeKey,
      loading: true,
      resources: [],
      events: [],
      totalMatches: 0,
      scannedTotal: 0,
      truncated: false,
      error: null,
    });
    const reqContext = snapshot.current_context;
    const reqScopeSig = selectedNsSignature;
    const dispatch = () => {
      searchTimerRef.current = null;
      sendToBackend({
        op: "search-category",
        requestId: reqId,
        category: activeKind,
        query: trimmed,
        context: reqContext,
        scopeSignature: reqScopeSig,
      });
    };
    if (immediate) {
      dispatch();
    } else {
      searchTimerRef.current = window.setTimeout(dispatch, 260);
    }
  }

  function removeDeletedFromRemoteSearch(removedKeys: Set<string>) {
    if (removedKeys.size === 0) return;
    setRemoteSearch((prev) => {
      if (!prev || prev.resources.length === 0) return prev;
      const nextResources = prev.resources.filter(
        (r) => !removedKeys.has(`${r.kind}:${r.namespace}/${r.name}`),
      );
      const diff = prev.resources.length - nextResources.length;
      if (diff <= 0) return prev;
      return {
        ...prev,
        resources: nextResources,
        totalMatches: Math.max(0, prev.totalMatches - diff),
      };
    });
  }

  const categoryHasContinueToken = Boolean(activePageInfo?.continue_token);
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!shouldRunClusterGroundTruthSearch(activeKind, trimmed, activePageInfo)) {
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current);
        searchTimerRef.current = null;
      }
      searchReqIdRef.current += 1;
      setRemoteSearch(null);
      return;
    }
    if (
      remoteSearch &&
      remoteSearch.category === activeKind &&
      remoteSearch.query === trimmed &&
      remoteSearch.scopeKey === currentScopeKey
    ) {
      return;
    }
    triggerGroundTruthSearch(trimmed, false);
    return () => {
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current);
        searchTimerRef.current = null;
      }
    };
  }, [searchQuery, activeKind, currentScopeKey, categoryHasContinueToken]);

  // Filtered and sorted rows for the active view
  const filteredResources = useMemo(() => {
    const q = searchQuery.trim();
    const useRemoteItems =
      Boolean(q) &&
      activeRemoteSearch !== null &&
      !activeRemoteSearch.loading &&
      !activeRemoteSearch.error &&
      activeKind !== "HelmRelease" &&
      activeKind !== "Event";
    const baseItems: ClusterResource[] = useRemoteItems
      ? activeRemoteSearch!.resources
      : activeKind === "HelmRelease"
        ? (snapshot.helm_releases || []).map((rel) => ({
            kind: "HelmRelease",
            name: rel.name,
            namespace: rel.namespace || "default",
            status: rel.status || "deployed",
            ready: rel.revision || "1",
            age: rel.updated || "",
            detail: rel.chart || "",
            containers: [],
            ports: [],
            data_keys: [],
            container_states: [],
            cpu: "",
            memory: "",
            restarts: 0,
            controlled_by_kind: "",
            controlled_by_name: "",
            pod_ip: "",
            host_ip: "",
            node_name: "",
            qos: rel.app_version || "",
            labels: [],
          }))
        : snapshot.resources || [];
    const list = useRemoteItems
      ? baseItems.filter(
          (r) =>
            r.kind === activeKind &&
            isResourceInNamespaceScope(r, snapshot.all_namespaces, selectedNamespaceSet),
        )
      : baseItems.filter(
          (r) =>
            r.kind === activeKind &&
            isResourceInNamespaceScope(r, snapshot.all_namespaces, selectedNamespaceSet) &&
            (!q || matchesResourceSearch(r, q, knownNamespacesLower)),
        );
    return list.slice().sort((a, b) => {
      if (sortCol === "cpu" || sortCol === "node_cpu") {
        const av =
          sortCol === "node_cpu"
            ? (parseNodeMetricRatio(a.cpu, "cpu")?.usedVal ?? -1)
            : cpuUnitsToNumber((a.cpu || "").split("/")[0]);
        const bv =
          sortCol === "node_cpu"
            ? (parseNodeMetricRatio(b.cpu, "cpu")?.usedVal ?? -1)
            : cpuUnitsToNumber((b.cpu || "").split("/")[0]);
        return sortAsc ? av - bv : bv - av;
      }
      if (sortCol === "memory" || sortCol === "node_memory") {
        const av =
          sortCol === "node_memory"
            ? (parseNodeMetricRatio(a.memory, "bytes")?.usedVal ?? -1)
            : unitsToBytes((a.memory || "").split("/")[0]);
        const bv =
          sortCol === "node_memory"
            ? (parseNodeMetricRatio(b.memory, "bytes")?.usedVal ?? -1)
            : unitsToBytes((b.memory || "").split("/")[0]);
        return sortAsc ? av - bv : bv - av;
      }
      if (sortCol === "node_disk") {
        const av = getNodeDiskSortValue(a);
        const bv = getNodeDiskSortValue(b);
        return sortAsc ? av - bv : bv - av;
      }
      if (sortCol === "restarts" || sortCol === "node_taints") {
        const av = a.restarts ?? 0;
        const bv = b.restarts ?? 0;
        return sortAsc ? av - bv : bv - av;
      }
      if (sortCol === "containers") {
        const av = (a.container_states?.length || a.containers?.length || 0);
        const bv = (b.container_states?.length || b.containers?.length || 0);
        return sortAsc ? av - bv : bv - av;
      }
      const valOf = (r: ClusterResource): string => {
        switch (sortCol) {
          case "controlled_by":
            return r.controlled_by_kind || r.controlled_by_name || "";
          case "ip":
          case "node_ip":
            return r.pod_ip || "";
          case "node":
          case "node_roles":
            return r.node_name || "";
          case "node_version":
          case "svc_type":
            return r.detail || "";
          case "cm_keys":
            return (r.data_keys || []).join(",");
          case "ns_labels":
            return (r.labels || []).join(",");
          case "crd_resource":
            return r.name.split(".")[0] || r.name;
          default:
            return String((r as any)[sortCol] ?? r.name ?? "");
        }
      };
      const av = valOf(a);
      const bv = valOf(b);
      return sortAsc ? av.localeCompare(bv, undefined, { numeric: true }) : bv.localeCompare(av, undefined, { numeric: true });
    });
  }, [
    snapshot.resources,
    snapshot.helm_releases,
    snapshot.all_namespaces,
    selectedNamespaceSet,
    activeRemoteSearch,
    knownNamespacesLower,
    activeKind,
    searchQuery,
    sortCol,
    sortAsc,
  ]);

  const selectedResource: ClusterResource | null = useMemo(() => {
    if (!selectedRowKey) return null;
    const matchFn = (r: ClusterResource) => `${r.kind}:${r.namespace}/${r.name}` === selectedRowKey;
    return (
      filteredResources.find(matchFn) ||
      (snapshot.resources || []).find(matchFn) ||
      drawerExtraPods.find(matchFn) ||
      drawerExtraResources.find(matchFn) ||
      (selectedResourceFallback && matchFn(selectedResourceFallback) ? selectedResourceFallback : null)
    );
  }, [filteredResources, snapshot.resources, drawerExtraPods, drawerExtraResources, selectedResourceFallback, selectedRowKey]);
  const drawerScope = [snapshot.current_context, selectedResource?.namespace].filter(Boolean).join(" / ");

  const DRAWER_METRICS_KINDS = useMemo(
    () => new Set(["Pod", "Node", "Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job"]),
    [],
  );
  const drawerSupportsMetrics = Boolean(selectedResource && DRAWER_METRICS_KINDS.has(selectedResource.kind));
  const drawerMetricsScopeKey = useMemo(() => {
    if (!selectedResource || !drawerSupportsMetrics) return "";
    return resourceMetricsScope(
      snapshot.current_context,
      selectedResource.kind,
      selectedResource.namespace || "",
      selectedResource.name,
    );
  }, [snapshot.current_context, selectedResource, drawerSupportsMetrics]);
  const drawerMetricsSamples = useMemo(
    () => (drawerMetricsScopeKey ? (resourceMetricsHistory.byScope[drawerMetricsScopeKey] ?? []) : []),
    [resourceMetricsHistory.byScope, drawerMetricsScopeKey],
  );
  const latestDrawerMetricsSample =
    drawerMetricsSamples.length > 0 ? drawerMetricsSamples[drawerMetricsSamples.length - 1] : null;
  const drawerPodNodeName =
    selectedResource?.kind === "Pod"
      ? String(drawerJson?.spec?.nodeName || selectedResource.node_name || "")
      : "";
  const drawerPodUid =
    selectedResource?.kind === "Pod" && typeof drawerJson?.metadata?.uid === "string"
      ? drawerJson.metadata.uid
      : "";
  const drawerWorkloadSelector = useMemo(() => {
    if (!selectedResource || selectedResource.kind === "Pod" || selectedResource.kind === "Node") return "";
    return extractWorkloadLabelSelector(drawerJson);
  }, [selectedResource, drawerJson]);
  const drawerWorkloadPodNamesKey = useMemo(() => {
    if (!selectedResource || !["ReplicaSet", "Job"].includes(selectedResource.kind)) return "";
    return drawerExtraPods.map((p) => p.name).join(",");
  }, [selectedResource, drawerExtraPods]);
  const drawerResourceLimits = useMemo(
    () =>
      selectedResource
        ? extractResourceLimits(
            selectedResource.kind,
            drawerJson,
            latestDrawerMetricsSample?.pod_count ?? drawerExtraPods.length,
          )
        : extractResourceLimits("", null),
    [selectedResource, drawerJson, latestDrawerMetricsSample?.pod_count, drawerExtraPods.length],
  );

  // Reset per-resource chart focus when switching the open drawer resource
  useEffect(() => {
    setSelectedChartVolume("all");
    setMetricsPaused(false);
    drawerMetricsInFlightRef.current = 0;
  }, [drawerMetricsScopeKey]);

  // Clear in-flight guard when nodeName or workload selector becomes known from drawerJson
  useEffect(() => {
    drawerMetricsInFlightRef.current = 0;
  }, [drawerPodNodeName, drawerWorkloadSelector]);

  // Active 5s live metrics poller while Details Drawer is open in overview mode
  useEffect(() => {
    if (
      !snapshot.connected ||
      !drawerOpen ||
      drawerMode !== "overview" ||
      !drawerSupportsMetrics ||
      !selectedResource ||
      metricsPaused
    ) {
      return;
    }
    const isWorkload = selectedResource.kind !== "Pod" && selectedResource.kind !== "Node";
    if (isWorkload && !drawerWorkloadSelector) {
      return;
    }
    const ctx = snapshot.current_context;
    const kind = selectedResource.kind;
    const ns = selectedResource.namespace || "";
    const name = selectedResource.name;
    const podNames = drawerWorkloadPodNamesKey ? drawerWorkloadPodNamesKey.split(",") : [];
    const includeDiskIo = (kind === "Pod" || kind === "Node") && metricsDiskMode === "io";

    let alive = true;
    let timerId: number | undefined;

    const sendSampleRequest = () => {
      if (!alive || !isPluginWindowActive(document)) return;
      const now = Date.now();
      if (drawerMetricsInFlightRef.current > 0 && now - drawerMetricsInFlightRef.current < 8_000) {
        return;
      }
      drawerMetricsInFlightRef.current = now;
      if (drawerMetricsSamples.length === 0) {
        setDrawerMetricsLoading(true);
      }
      sendToBackend({
        op: "fetch-resource-metrics",
        context: ctx,
        kind,
        namespace: ns,
        name,
        nodeName: drawerPodNodeName,
        podUid: drawerPodUid,
        selector: drawerWorkloadSelector,
        podNames,
        includeDiskIo,
      });
    };

    // Immediate sample on open / resource change / Disk I/O toggle, then every 5s
    sendSampleRequest();
    timerId = window.setInterval(sendSampleRequest, DRAWER_METRICS_POLL_MS);

    return () => {
      alive = false;
      if (timerId !== undefined) window.clearInterval(timerId);
    };
  }, [
    snapshot.connected,
    snapshot.current_context,
    drawerOpen,
    drawerMode,
    drawerSupportsMetrics,
    selectedResource?.kind,
    selectedResource?.namespace,
    selectedResource?.name,
    drawerPodNodeName,
    drawerPodUid,
    drawerWorkloadSelector,
    drawerWorkloadPodNamesKey,
    metricsDiskMode,
    metricsPaused,
    drawerMetricsTick,
  ]);

  const selectedCheckedResources = useMemo(
    () => filteredResources.filter((r) => Boolean(checkedRows[`${r.kind}:${r.namespace}/${r.name}`])),
    [filteredResources, checkedRows],
  );

  function executeBulkDelete(forceDelete = bulkDeleteForce) {
    if (selectedCheckedResources.length === 0) return;
    const items = selectedCheckedResources.map((r) => ({
      kind: r.kind,
      namespace: r.namespace || "",
      name: r.name,
      force: forceDelete,
    }));
    const removedSet = new Set(selectedCheckedResources.map((r) => `${r.kind}:${r.namespace}/${r.name}`));
    if (selectedRowKey && removedSet.has(selectedRowKey)) {
      setDrawerOpen(false);
      setSelectedRowKey(null);
    }
    setCheckedRows({});
    setBulkDeleteConfirmOpen(false);
    setBulkDeleteForce(false);
    setBanner({
      text: `${forceDelete ? "Force-removing" : "Removing"} ${items.length} selected item(s)…`,
      isError: false,
    });
    setSnapshot((prev) => ({
      ...prev,
      resources: (prev.resources || []).filter((r) => !removedSet.has(`${r.kind}:${r.namespace}/${r.name}`)),
      helm_releases: (prev.helm_releases || []).filter(
        (rel) => !removedSet.has(`HelmRelease:${rel.namespace || "default"}/${rel.name}`),
      ),
    }));
    removeDeletedFromRemoteSearch(removedSet);
    sendToBackend({
      op: "delete-batch",
      force: forceDelete,
      items,
    });
  }

  const allAvailableNamespaces = useMemo(() => {
    const set = new Set<string>(snapshot.namespaces || []);
    if (snapshot.current_namespace) set.add(snapshot.current_namespace);
    for (const ns of snapshot.selected_namespaces || []) {
      if (ns) set.add(ns);
    }
    for (const r of snapshot.resources || []) {
      if (r.kind === "Namespace" && r.name) set.add(r.name);
      else if (r.namespace) set.add(r.namespace);
    }
    return Array.from(set).filter(Boolean).sort();
  }, [snapshot.namespaces, snapshot.current_namespace, snapshot.selected_namespaces, snapshot.resources]);

  const matchingNamespaces = useMemo(() => {
    const q = nsSearch.trim().toLowerCase();
    return q ? allAvailableNamespaces.filter((ns) => ns.toLowerCase().includes(q)) : allAvailableNamespaces;
  }, [allAvailableNamespaces, nsSearch]);

  useEffect(() => {
    if (!nsMenuOpen) return;
    let nextScroll = 0;
    const anchorNs = selectedNamespaces[0] || snapshot.current_namespace;
    if (!snapshot.all_namespaces && anchorNs && !nsSearch.trim()) {
      const idx = matchingNamespaces.indexOf(anchorNs);
      if (idx > 4) {
        nextScroll = Math.max(0, (idx - 3) * NS_OPTION_ROW_HEIGHT);
      }
    }
    setNsScrollTop(nextScroll);
    requestAnimationFrame(() => {
      if (nsListRef.current) {
        nsListRef.current.scrollTop = nextScroll;
      }
    });
  }, [nsMenuOpen]);

  const nsVirtualWin = useMemo(
    () => computeVirtualWindow(matchingNamespaces.length, nsScrollTop, NS_VIEWPORT_HEIGHT, NS_OPTION_ROW_HEIGHT, 10, 50),
    [matchingNamespaces.length, nsScrollTop],
  );

  const visibleNamespaces = useMemo(
    () => matchingNamespaces.slice(nsVirtualWin.start, nsVirtualWin.end),
    [matchingNamespaces, nsVirtualWin.start, nsVirtualWin.end],
  );

  const filteredEvents = useMemo(() => {
    const q = searchQuery.trim();
    const useRemoteEvents =
      Boolean(q) &&
      activeKind === "Event" &&
      activeRemoteSearch !== null &&
      !activeRemoteSearch.loading &&
      !activeRemoteSearch.error;
    const base = useRemoteEvents ? activeRemoteSearch!.events : snapshot.events || [];
    const scopedBase = snapshot.all_namespaces
      ? base
      : base.filter((ev) => Boolean(ev.namespace) && selectedNamespaceSet.has(ev.namespace));
    const matched = useRemoteEvents
      ? scopedBase.slice()
      : q
        ? scopedBase.filter((ev) => matchesEventSearch(ev, q))
        : scopedBase.slice();
    matched.sort((a, b) => {
      if (sortCol === "count") {
        const av = Number(a.count) || 0;
        const bv = Number(b.count) || 0;
        return sortAsc ? av - bv : bv - av;
      }
      const valOf = (ev: ClusterEvent): string => {
        switch (sortCol) {
          case "type":
            return ev.event_type || "";
          case "message":
            return ev.message || "";
          case "namespace":
            return ev.namespace || "";
          case "object":
            return `${ev.kind}: ${ev.object}`;
          case "age":
            return ev.last_seen || "";
          default:
            return ev.last_seen || "";
        }
      };
      const av = valOf(a);
      const bv = valOf(b);
      return sortAsc ? av.localeCompare(bv) : bv.localeCompare(av);
    });
    return matched;
  }, [
    snapshot.events,
    snapshot.all_namespaces,
    selectedNamespaceSet,
    activeKind,
    activeRemoteSearch,
    searchQuery,
    sortCol,
    sortAsc,
  ]);

  const filteredWorkspace = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const matched = q
      ? workspace.filter(
          (w) =>
            (w.name || "").toLowerCase().includes(q) ||
            (w.kind || "").toLowerCase().includes(q) ||
            (w.namespace || "").toLowerCase().includes(q) ||
            (w.path || "").toLowerCase().includes(q),
        )
      : workspace.slice();
    matched.sort((a, b) => {
      const av = String((a as any)[sortCol] ?? a.name ?? "");
      const bv = String((b as any)[sortCol] ?? b.name ?? "");
      return sortAsc ? av.localeCompare(bv) : bv.localeCompare(av);
    });
    return matched;
  }, [workspace, searchQuery, sortCol, sortAsc]);

  const activeTotalFilteredRows =
    activeKind === "Event"
      ? filteredEvents.length
      : activeKind === "Workspace"
        ? filteredWorkspace.length
        : filteredResources.length;

  // Active columns configuration and content-based auto-fit for the current kind
  const baseCols = useMemo(() => columnsForKind(activeKind), [activeKind]);
  const autoWidths = useMemo(() => {
    const pad = 14;
    const chipPad = 12;
    const textW = (measure: TextMeasurer, s: string, medium = false) => Math.ceil(measure(s, medium)) + pad;
    if (activeKind === "ClusterCatalog") {
      return autoFitColumnWidths(
        baseCols,
        catalogList.length,
        (colId, idx, measure) => {
          const c = catalogList[idx];
          switch (colId) {
            case "name":
              return 24 + 8 + Math.ceil(measure(c.name, true)) + 8 + 24 + pad;
            case "source":
              return textW(measure, "local");
            case "labels":
              return textW(measure, `file=${c.source || "~/.kube/config"}`) + chipPad;
            case "distro":
              return textW(measure, c.distro || "-");
            case "version":
              return textW(measure, c.version || "-");
            case "nodes":
              return textW(measure, String(c.nodes ?? "-"));
            case "status":
              return textW(measure, c.name === snapshot.current_context ? "connected" : "disconnected", true);
            default:
              return 0;
          }
        },
        undefined,
        sortCol,
      );
    }
    if (activeKind === "Event") {
      return autoFitColumnWidths(
        baseCols,
        filteredEvents.length,
        (colId, idx, measure) => {
          const ev = filteredEvents[idx];
          switch (colId) {
            case "object":
              return textW(measure, `${ev.kind}: ${ev.object}`);
            case "type":
              return textW(measure, ev.event_type, true);
            case "message":
              return textW(measure, ev.message);
            case "namespace":
              return textW(measure, ev.namespace);
            case "count":
              return textW(measure, String(ev.count));
            case "age":
              return textW(measure, formatCompactAge(ev.last_seen));
            default:
              return 0;
          }
        },
        undefined,
        sortCol,
      );
    }
    if (activeKind === "Workspace") {
      return autoFitColumnWidths(
        baseCols,
        filteredWorkspace.length,
        (colId, idx, measure) => {
          const w = filteredWorkspace[idx];
          switch (colId) {
            case "name":
              return textW(measure, w.name);
            case "kind":
              return textW(measure, w.kind);
            case "namespace":
              return textW(measure, w.namespace);
            case "path":
              return 16 + 6 + textW(measure, `${w.path}:${w.line + 1}`);
            default:
              return 0;
          }
        },
        undefined,
        sortCol,
      );
    }
    return autoFitColumnWidths(
      baseCols,
      filteredResources.length,
      (colId, idx, measure) => {
        const res = filteredResources[idx];
        switch (colId) {
          case "name":
            return textW(measure, res.name, true);
          case "warning":
            return 28;
          case "namespace":
            return textW(measure, res.namespace || "default");
          case "containers": {
            const count = res.container_states?.length || res.containers?.length || 0;
            return count > 0 ? count * 9 + (count - 1) * 5 + pad : pad;
          }
          case "cpu":
            return textW(measure, res.cpu || "N/A");
          case "memory":
            return textW(measure, res.memory || "N/A");
          case "restarts":
            return textW(measure, String(res.restarts ?? 0));
          case "controlled_by":
            return textW(measure, res.controlled_by_kind || "-");
          case "ip":
            return textW(measure, res.pod_ip || "-");
          case "node":
            return textW(measure, res.node_name || "-");
          case "qos":
            return textW(measure, res.qos || "-");
          case "age":
            return textW(measure, formatCompactAge(res.age));
          case "status":
            return textW(measure, res.status === "Completed" ? "Succeeded" : res.status, true);
          case "node_cpu":
            return res.cpu?.includes("/") ? Math.max(96, textW(measure, res.cpu.replace("/", " / "))) : textW(measure, "N/A");
          case "node_memory":
            return res.memory?.includes("/")
              ? Math.max(106, textW(measure, res.memory.replace("/", " / ")))
              : textW(measure, "N/A");
          case "node_disk": {
            if (!res.disk?.includes("/")) return textW(measure, "N/A");
            const extraCnt = res.disk_volumes && res.disk_volumes.length > 1 ? res.disk_volumes.length - 1 : 0;
            const badgeW = extraCnt > 0 ? Math.ceil(measure(`+${extraCnt}`)) + 14 : 0;
            return Math.max(112, textW(measure, res.disk.replace("/", " / ")) + badgeW);
          }
          case "node_roles":
            return textW(measure, res.host_ip || "");
          case "node_taints":
            return textW(measure, String(res.restarts ?? (res.containers ? res.containers.length : 0)));
          case "node_version":
            return textW(measure, res.ready || "-");
          case "node_ip":
            return textW(measure, res.pod_ip || res.detail || "-");
          case "node_schedulable":
            return textW(measure, res.qos || (res.status.includes("SchedulingDisabled") ? "False" : "True")) + chipPad;
          case "node_conditions":
            return textW(measure, res.status, true);
          case "node_instance":
            return textW(measure, res.controlled_by_kind || "-");
          case "node_group":
            return textW(measure, res.controlled_by_name || "-");
          case "node_kernel":
            return textW(measure, res.node_name || "-");
          case "wl_ready":
          case "wl_ready_cnt":
          case "wl_updated":
          case "wl_available":
            return textW(measure, (res.ready || "0/0").split("/")[0] || "0");
          case "wl_desired": {
            const parts = (res.ready || "0/0").split("/");
            return textW(measure, parts[1] ?? parts[0] ?? "0");
          }
          case "wl_conditions":
            return res.status === "Ready"
              ? Math.ceil(measure("Available", true)) + 8 + Math.ceil(measure("Progressing", true)) + pad
              : textW(measure, res.status, true);
          case "cj_suspend":
            return textW(measure, res.status === "Suspended" ? "True" : "False") + chipPad;
          case "svc_type":
            return textW(measure, res.status);
          case "svc_status":
            return textW(measure, "Active", true);
          case "cm_keys":
            return textW(measure, (res.data_keys?.length ? res.data_keys.join(", ") : res.detail) || "-");
          case "ns_labels": {
            const chips = (res.labels || []).slice(0, 3);
            return chips.reduce((sum, l) => sum + Math.ceil(measure(l)) + chipPad + 4, pad);
          }
          case "ready":
            return textW(measure, res.ready);
          case "detail":
            return textW(measure, res.detail);
          case "crd_resource":
            return textW(measure, res.controlled_by_kind || res.name);
          default:
            return 0;
        }
      },
      undefined,
      sortCol,
    );
  }, [activeKind, baseCols, filteredResources, filteredEvents, filteredWorkspace, catalogList, snapshot.current_context, sortCol]);

  const layout = layouts[activeKind] ?? {};
  const isOverview = activeKind === "ClusterOverview" || activeKind === "WorkloadsOverview";
  const resourceActions = !["ClusterCatalog", "Event", "Workspace"].includes(activeKind);
  const checkboxWidth = resourceActions && activeKind !== "Node" ? 34 : 0;
  const actionsWidth = resourceActions ? 32 : 0;
  const availableColsWidth = viewportWidth > 0 ? Math.max(0, viewportWidth - checkboxWidth - actionsWidth) : 0;
  const columns = tableColumns(
    baseCols,
    resizePreview?.kind === activeKind
      ? { ...layout, widths: { ...layout.widths, [resizePreview.id]: resizePreview.width } }
      : layout,
    availableColsWidth,
    autoWidths,
  );
  const { ordered: orderedCols, visible: visibleCols, pinned } = columns;
  const totalTableWidth = columns.total + checkboxWidth + actionsWidth;
  const tableOverflows = viewportWidth > 0 && totalTableWidth > viewportWidth;
  const tableStyle = tableOverflows ? { width: totalTableWidth, minWidth: "100%" } : { width: "100%" };
  const hasManualWidths = Object.keys(layout.widths || {}).length > 0;
  const flexColId =
    !resourceActions && !tableOverflows
      ? activeKind === "Event"
        ? "message"
        : activeKind === "Workspace"
          ? "path"
          : visibleCols[visibleCols.length - 1]?.id
      : null;

  useEffect(() => {
    if (tableContainerRef.current) measureOverflow(tableContainerRef.current);
  }, [totalTableWidth, viewportWidth, activeKind]);

  function saveLayout(next: ColumnLayout) {
    setLayouts((prev) => ({ ...prev, [activeKind]: next }));
    sendToBackend({ op: "save-column-layout", kind: activeKind, layout: next });
  }

  function resetColWidth(colId: string) {
    if (!layout.widths || layout.widths[colId] === undefined) return;
    const nextWidths = { ...layout.widths };
    delete nextWidths[colId];
    saveLayout({ ...layout, widths: nextWidths });
  }

  function moveColumn(colId: string, dir: -1 | 1) {
    const ids = orderedCols.map((c) => c.id);
    const idx = ids.indexOf(colId);
    const target = idx + dir;
    if (idx <= 0 || target <= 0 || target >= ids.length) return;
    const next = ids.slice();
    const [removed] = next.splice(idx, 1);
    next.splice(target, 0, removed);
    saveLayout({ ...layout, order: next });
  }

  function startColResize(e: React.MouseEvent, col: ColumnDef) {
    e.stopPropagation();
    e.preventDefault();
    const startX = e.clientX;
    const startW = columns.width(col);
    const minW = col.id === "warning" ? 28 : 36;
    let nextW = startW;
    const onMove = (ev: MouseEvent) => {
      nextW = Math.max(minW, Math.round(startW + (ev.clientX - startX)));
      setResizePreview({ kind: activeKind, id: col.id, width: nextW });
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      setResizePreview(null);
      if (nextW !== startW) saveLayout({ ...layout, widths: { ...layout.widths, [col.id]: nextW } });
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  const columnHeaders = visibleCols.map((col) => (
    <th
      key={col.id}
      className={[
        "sortable",
        col === pinned ? "fl-pinned" : "",
        col.id === "warning" ? "fl-icon-col" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      style={{
        width: col.id === flexColId && !layout.widths?.[col.id] ? undefined : columns.width(col),
        textAlign: col.align || "left",
      }}
      onClick={() => {
        if (sortCol === col.id) setSortAsc((v) => !v);
        else {
          setSortCol(col.id);
          setSortAsc(true);
        }
      }}
    >
      {col.label}
      {sortCol === col.id && <span style={{ marginLeft: 4 }}>{sortAsc ? "▲" : "▼"}</span>}
      <div
        className="fl-col-resizer"
        title="Drag to resize, double-click to auto-fit"
        onMouseDown={(e) => startColResize(e, col)}
        onDoubleClick={(e) => {
          e.stopPropagation();
          resetColWidth(col.id);
        }}
        onClick={(e) => e.stopPropagation()}
      />
    </th>
  ));

  const virtualWin = useMemo(
    () => computeVirtualWindow(activeTotalFilteredRows, tableScrollTop, tableViewportHeight),
    [activeTotalFilteredRows, tableScrollTop, tableViewportHeight],
  );

  const visibleResources = useMemo(
    () => filteredResources.slice(virtualWin.start, virtualWin.end),
    [filteredResources, virtualWin.start, virtualWin.end],
  );

  const visibleNodeNames = useMemo(() => {
    if (activeKind !== "Node") return [];
    return computeVisibleNodeNames(filteredResources, tableScrollTop, tableViewportHeight);
  }, [activeKind, filteredResources, tableScrollTop, tableViewportHeight]);
  const visibleNodeNamesKey = visibleNodeNames.join(",");

  // Debounced on-demand Node metrics fetcher: hydrates cluster-wide CPU/Memory (gzipped
  // metrics.k8s.io/v1beta1/nodes) and visible-row multi-volume Disk metrics (cAdvisor -> stats/summary).
  useEffect(() => {
    if (!snapshot.connected || activeKind !== "Node" || visibleNodeNames.length === 0) {
      return;
    }
    const ctx = snapshot.current_context;
    const id = window.setTimeout(() => {
      const now = Date.now();
      if (nodeMetricsInFlightRef.current > 0 && now - nodeMetricsInFlightRef.current < 10_000) {
        return;
      }
      const force = nodeMetricsForceRef.current;
      const topState = nodeTopRequestedAtRef.current;
      const needTop = force || topState.context !== ctx || now - topState.at >= 30_000;
      const needDiskNodes =
        !force && nodeMetricsMeta.nodesProxyForbidden
          ? []
          : visibleNodeNames.filter((n) => {
              if (force) return true;
              const last = nodeMetricsRequestedRef.current.get(`${ctx}|${n}`) ?? 0;
              return now - last >= 45_000;
            });
      if (!needTop && needDiskNodes.length === 0) {
        return;
      }
      nodeMetricsForceRef.current = false;
      nodeMetricsInFlightRef.current = now;
      if (needTop) {
        nodeTopRequestedAtRef.current = { context: ctx, at: now };
      }
      setNodeMetricsMeta((prev) => ({ ...prev, loading: true }));
      sendToBackend({
        op: "fetch-node-metrics",
        context: ctx,
        nodeNames: needDiskNodes.length > 0 ? needDiskNodes : visibleNodeNames,
        includeClusterTop: needTop,
        force,
      });
    }, 150);
    return () => window.clearTimeout(id);
  }, [
    snapshot.connected,
    snapshot.current_context,
    activeKind,
    visibleNodeNamesKey,
    nodeMetricsMeta.nodesProxyForbidden,
    nodeMetricsTrigger,
  ]);

  // Periodic active-window refresh for Node metrics (every 30s) while viewing Nodes
  useEffect(() => {
    if (!snapshot.connected || activeKind !== "Node") return;
    const id = window.setInterval(() => {
      if (isPluginWindowActive(document)) {
        setNodeMetricsTrigger((n) => (n + 1) % 1_000_000);
      }
    }, 30_000);
    return () => window.clearInterval(id);
  }, [snapshot.connected, snapshot.current_context, activeKind]);

  const visibleEvents = useMemo(
    () => filteredEvents.slice(virtualWin.start, virtualWin.end),
    [filteredEvents, virtualWin.start, virtualWin.end],
  );

  const visibleWorkspace = useMemo(
    () => filteredWorkspace.slice(virtualWin.start, virtualWin.end),
    [filteredWorkspace, virtualWin.start, virtualWin.end],
  );

  const rawActiveCategoryCount = useMemo(() => {
    if (activeKind === "Event") {
      return (snapshot.events || []).filter(
        (ev) => snapshot.all_namespaces || (Boolean(ev.namespace) && selectedNamespaceSet.has(ev.namespace)),
      ).length;
    }
    if (activeKind === "HelmRelease") {
      return (snapshot.helm_releases || []).filter(
        (rel) => snapshot.all_namespaces || selectedNamespaceSet.has(rel.namespace || "default"),
      ).length;
    }
    return (snapshot.resources || []).filter(
      (r) => r.kind === activeKind && isResourceInNamespaceScope(r, snapshot.all_namespaces, selectedNamespaceSet),
    ).length;
  }, [
    snapshot.events,
    snapshot.helm_releases,
    snapshot.resources,
    snapshot.all_namespaces,
    selectedNamespaceSet,
    activeKind,
  ]);

  const hasSearchQuery = Boolean(searchQuery.trim());
  const paginationStatus = useMemo(() => {
    const shownCount = activeKind === "Event" ? filteredEvents.length : filteredResources.length;
    const base = formatPaginationStatus(activePageInfo, shownCount, rawActiveCategoryCount, hasSearchQuery);
    if (activeRemoteSearch) {
      return {
        ...base,
        subheaderText: formatGroundTruthSearchSummary(activeRemoteSearch, shownCount, base.estTotal),
      };
    }
    return base;
  }, [
    activePageInfo,
    activeKind,
    activeRemoteSearch,
    filteredEvents.length,
    filteredResources.length,
    rawActiveCategoryCount,
    hasSearchQuery,
  ]);

  function maybeAutoLoadMore(el: HTMLDivElement | null) {
    if (!el) return;
    if (
      activeKind === "ClusterCatalog" ||
      activeKind === "Workspace" ||
      activeKind === "ClusterOverview" ||
      activeKind === "WorkloadsOverview" ||
      activeKind === "HelmRelease" ||
      activeKind === "CustomResourceDefinition"
    ) {
      return;
    }
    if (
      shouldTriggerAutoLoadMore({
        hasMore: paginationStatus.hasMore,
        isLoading: pageLoading || loadingMore,
        hasSearch: hasSearchQuery,
        rawLoadedCount: rawActiveCategoryCount,
        scrollTop: el.scrollTop,
        viewportHeight: el.clientHeight || tableViewportHeight,
        scrollHeight: el.scrollHeight,
      })
    ) {
      requestNextStreamBatch("append");
    }
  }

  useEffect(() => {
    maybeAutoLoadMore(tableContainerRef.current);
  }, [
    activeKind,
    rawActiveCategoryCount,
    paginationStatus.hasMore,
    pageLoading,
    loadingMore,
    hasSearchQuery,
    tableViewportHeight,
  ]);

  function renderTableSentinelRow(
    colSpan: number,
    labelPlural: string,
    rawCount: number,
    filteredCount: number,
    supportsCursorStream: boolean,
  ): React.ReactNode {
    const labelLower = labelPlural.toLowerCase();
    const hasMore = supportsCursorStream && paginationStatus.hasMore;
    const estTotal = Math.max(rawCount, paginationStatus.estTotal || rawCount);

    if (hasMore && (loadingMore || pageLoading)) {
      return (
        <tr className="fl-table-sentinel-row">
          <td colSpan={colSpan}>
            <div className="fl-table-sentinel">
              <span className="fl-sentinel-spinner" aria-hidden="true" />
              <span>
                Loading more {labelLower}… ({rawCount.toLocaleString()} of {estTotal.toLocaleString()} loaded)
              </span>
            </div>
          </td>
        </tr>
      );
    }

    if (hasMore && rawCount >= SOFT_AUTO_LOAD_CAP) {
      return (
        <tr className="fl-table-sentinel-row">
          <td colSpan={colSpan}>
            <div className="fl-table-sentinel">
              <span>
                Loaded {rawCount.toLocaleString()} of {estTotal.toLocaleString()} {labelLower} · Narrow by Namespace or
                Search, or
              </span>
              <button
                type="button"
                className="fl-sentinel-btn"
                disabled={pageLoading || loadingMore}
                onClick={(e) => {
                  e.stopPropagation();
                  requestNextStreamBatch("replace");
                }}
              >
                Load next {pageSize} window →
              </button>
            </div>
          </td>
        </tr>
      );
    }

    if (hasMore && hasSearchQuery) {
      if (activeRemoteSearch?.loading) {
        return (
          <tr className="fl-table-sentinel-row">
            <td colSpan={colSpan}>
              <div className="fl-table-sentinel">
                <span className="fl-sentinel-spinner" aria-hidden="true" />
                <span>
                  Searching all {estTotal.toLocaleString()} {labelLower} in cluster for "{activeRemoteSearch.query}"…
                </span>
              </div>
            </td>
          </tr>
        );
      }
      if (activeRemoteSearch && !activeRemoteSearch.error) {
        const scanned = Math.max(activeRemoteSearch.scannedTotal || 0, estTotal);
        if (filteredCount === 0) {
          return (
            <tr className="fl-table-sentinel-row">
              <td colSpan={colSpan}>
                <div className="fl-table-sentinel fl-table-sentinel-end">
                  <span>
                    No matching {labelLower} found across all {scanned.toLocaleString()} items in cluster.
                  </span>
                </div>
              </td>
            </tr>
          );
        }
        return (
          <tr className="fl-table-sentinel-row">
            <td colSpan={colSpan}>
              <div className="fl-table-sentinel fl-table-sentinel-end">
                <span>
                  {activeRemoteSearch.truncated
                    ? `Showing first ${filteredCount.toLocaleString()} of ${activeRemoteSearch.totalMatches.toLocaleString()} matching ${labelLower} across ${scanned.toLocaleString()} items · Add another keyword or namespace to narrow`
                    : `Cluster search complete · All ${activeRemoteSearch.totalMatches.toLocaleString()} matching ${labelLower} across ${scanned.toLocaleString()} items shown`}
                </span>
              </div>
            </td>
          </tr>
        );
      }
      return (
        <tr className="fl-table-sentinel-row">
          <td colSpan={colSpan}>
            <div className="fl-table-sentinel">
              <span>
                {filteredCount.toLocaleString()} matching in {rawCount.toLocaleString()} loaded of{" "}
                {estTotal.toLocaleString()} {labelLower}
              </span>
              <button
                type="button"
                className="fl-sentinel-btn"
                disabled={pageLoading || loadingMore}
                onClick={(e) => {
                  e.stopPropagation();
                  triggerGroundTruthSearch(searchQuery.trim(), true);
                }}
              >
                Retry cluster search
              </button>
            </div>
          </td>
        </tr>
      );
    }

    if (hasMore) {
      return (
        <tr className="fl-table-sentinel-row">
          <td colSpan={colSpan}>
            <div className="fl-table-sentinel">
              <span>
                {rawCount.toLocaleString()} of {estTotal.toLocaleString()} {labelLower} loaded · Scroll down to load
                more
              </span>
            </div>
          </td>
        </tr>
      );
    }

    if (rawCount <= 0) {
      return null;
    }

    return (
      <tr className="fl-table-sentinel-row">
        <td colSpan={colSpan}>
          <div className="fl-table-sentinel fl-table-sentinel-end">
            <span>
              {hasSearchQuery
                ? `End of list · Showing ${filteredCount.toLocaleString()} matching of ${rawCount.toLocaleString()} ${labelLower}`
                : `End of list · All ${rawCount.toLocaleString()} ${labelLower} loaded`}
            </span>
          </div>
        </td>
      </tr>
    );
  }

  function getPodContainerItems(
    res: ClusterResource,
    json: Record<string, any> | null,
    includeTerminated = false,
  ): Array<{ name: string; cls: string; tag?: string }> {
    const items: Array<{ name: string; cls: string; tag?: string }> = [];
    const seen = new Set<string>();
    const clsFor = (
      state: string,
      ready: boolean,
      reason: string,
      isEphemeral?: boolean,
      isSidecar?: boolean,
    ): string => {
      if (state === "terminated") {
        return reason === "Completed" || res.status === "Succeeded" ? "completed" : "failed";
      }
      if (isEphemeral && state === "running") return "ephemeral";
      if (isSidecar && state === "running" && ready) return "sidecar";
      if (state === "waiting" || !ready) return "waiting";
      return "running";
    };

    const sidecarSet = new Set<string>();
    for (const ic of json?.spec?.initContainers || []) {
      if (ic?.name && ic?.restartPolicy === "Always") {
        sidecarSet.add(ic.name);
      }
    }

    for (const cs of res.container_states || []) {
      if (!cs.name || seen.has(cs.name)) continue;
      seen.add(cs.name);
      const isSidecar = Boolean(cs.is_sidecar || sidecarSet.has(cs.name));
      const isRegularInit = Boolean(cs.is_init && !isSidecar);
      if (!includeTerminated && cs.state === "terminated" && (isRegularInit || cs.is_ephemeral)) {
        continue;
      }
      const tag = cs.is_ephemeral ? "ephemeral" : isSidecar ? "sidecar" : isRegularInit ? "init" : undefined;
      items.push({
        name: cs.name,
        cls: clsFor(cs.state, cs.ready, cs.reason, cs.is_ephemeral, isSidecar),
        tag,
      });
    }

    const statusMap = new Map<string, any>();
    for (const cs of json?.status?.containerStatuses || []) {
      if (cs?.name) statusMap.set(cs.name, cs);
    }
    for (const cs of json?.status?.initContainerStatuses || []) {
      if (cs?.name) statusMap.set(cs.name, cs);
    }
    for (const cs of json?.status?.ephemeralContainerStatuses || []) {
      if (cs?.name) statusMap.set(cs.name, cs);
    }

    for (const c of json?.spec?.containers || []) {
      if (c?.name && !seen.has(c.name)) {
        seen.add(c.name);
        const st = statusMap.get(c.name);
        const running = Boolean(st?.state?.running);
        const ready = st?.ready !== undefined ? Boolean(st.ready) : res.status === "Running";
        items.push({ name: c.name, cls: running || ready ? "running" : "waiting" });
      }
    }
    for (const ic of json?.spec?.initContainers || []) {
      if (ic?.name && !seen.has(ic.name)) {
        const isSidecar = ic.restartPolicy === "Always";
        const st = statusMap.get(ic.name);
        const running = Boolean(st?.state?.running);
        if (!includeTerminated && !isSidecar && !running) continue;
        seen.add(ic.name);
        items.push({
          name: ic.name,
          cls: running ? (isSidecar ? "sidecar" : "running") : "completed",
          tag: isSidecar ? "sidecar" : "init",
        });
      }
    }
    for (const ec of json?.spec?.ephemeralContainers || []) {
      if (ec?.name && !seen.has(ec.name)) {
        const st = statusMap.get(ec.name);
        const running = st ? Boolean(st?.state?.running) : true;
        if (!includeTerminated && !running) continue;
        seen.add(ec.name);
        items.push({
          name: ec.name,
          cls: running ? "ephemeral" : "completed",
          tag: "ephemeral",
        });
      }
    }
    for (const cname of res.containers || []) {
      if (cname && !seen.has(cname)) {
        seen.add(cname);
        const st = statusMap.get(cname);
        const running = Boolean(st?.state?.running);
        const ready = st?.ready !== undefined ? Boolean(st.ready) : res.status === "Running";
        items.push({ name: cname, cls: running || ready ? "running" : "waiting" });
      }
    }
    return items;
  }

  function openPodLogsInEditorTab(res: ClusterResource, containerName: string) {
    const ns = res.namespace || snapshot.current_namespace || "default";
    const ctx = snapshot.current_context;
    const args: string[] = [];
    if (ctx) args.push(`--context=${ctx}`);
    if (ns) args.push("-n", ns);
    args.push("logs", "-f", "--tail=500", res.name);
    if (containerName) args.push("-c", containerName);
    const title = containerName ? `Logs: ${res.name} (${containerName})` : `Logs: ${res.name}`;
    const rawKey = `k8s-log:${ctx}|${ns}|${res.name}|${containerName}`;
    const key = rawKey.length <= 128 ? rawKey : rawKey.slice(0, 128);
    sendToBackend({
      op: "open-log-tab",
      key,
      title,
      program: "kubectl",
      args,
      toggles: [
        { id: "timestamps", label: "Timestamps", args: ["--timestamps=true"] },
        { id: "previous", label: "Previous", args: ["--previous"] },
      ],
    });
  }

  function openResourceYamlInEditorTab(res: ClusterResource, contextOverride?: string) {
    const ctx = contextOverride || snapshotContextRef.current || snapshot.current_context;
    const ns = res.namespace || "";
    const displayKind = res.kind.startsWith("CR:") ? res.controlled_by_kind || res.kind.slice(3) : res.kind;
    const title = `${displayKind}: ${res.name}.yaml`;
    const rawKey = `k8s-yaml:${ctx}|${ns}|${res.kind}|${res.name}`;
    const key = rawKey.length <= 128 ? rawKey : rawKey.slice(0, 128);
    setBanner({ text: `Loading ${displayKind}/${res.name} YAML…`, isError: false });
    sendToBackend({
      op: "open-resource-yaml",
      key,
      title,
      context: ctx,
      namespace: ns,
      kind: res.kind,
      name: res.name,
    });
  }

  function openPodShellInTerminalTab(res: ClusterResource, containerName: string, debugImage?: string) {
    const ns = res.namespace || snapshot.current_namespace || "default";
    const ctx = snapshot.current_context;
    sendToBackend({
      op: debugImage ? "debug-shell" : "exec-shell",
      context: ctx,
      namespace: ns,
      name: res.name,
      container: containerName || null,
      image: debugImage || null,
    });
  }

  function openNodeShellInTerminalTab(res: ClusterResource, mode: string = "host") {
    const ctx = snapshot.current_context;
    sendToBackend({
      op: "node-shell",
      context: ctx,
      name: res.name,
      mode,
    });
  }

  function openResourceDrawer(
    res: ClusterResource,
    mode: "overview" | "yaml" | "logs" | "describe" | "shell" = "overview",
    contextOverride?: string,
  ) {
    const effectiveContext = contextOverride || snapshotContextRef.current || snapshot.current_context;
    if (mode === "yaml") {
      openResourceYamlInEditorTab(res, effectiveContext);
      return;
    }
    if (mode === "logs") {
      const firstContainer = (res.containers && res.containers[0]) || "";
      openPodLogsInEditorTab(res, firstContainer);
      return;
    }
    if (mode === "shell") {
      if (res.kind === "Node") {
        openNodeShellInTerminalTab(res, "host");
      } else {
        const firstContainer = (res.containers && res.containers[0]) || "";
        openPodShellInTerminalTab(res, firstContainer);
      }
      return;
    }
    const key = `${res.kind}:${res.namespace}/${res.name}`;
    drawerOpenRef.current = true;
    selectedRowKeyRef.current = key;
    setSelectedRowKey(key);
    setSelectedResourceFallback(res);
    setDrawerOpen(true);
    setDrawerMode(mode);
    setBanner((prev) => resolveBannerOnDrawerOpen(prev));
    setLogContainerMenuOpen(false);
    setShellContainerMenuOpen(false);
    const firstContainer = (res.containers && res.containers[0]) || "";
    setLogContainer(firstContainer);
    if (mode === "overview") {
      drawerPodUidRef.current = "";
      setDrawerJson(null);
      setDrawerExtraPods([]);
      setDrawerExtraResources([]);
      setDrawerExtraParents([]);
      setDrawerExtraEvents([]);
      setDrawerNodeDiskVolumes(res.kind === "Node" ? res.disk_volumes || [] : []);
      setDrawerNodeDiskReason(res.kind === "Node" ? res.disk_reason || "" : "");
      sendToBackend({
        op: "inspect-json",
        context: effectiveContext,
        kind: res.kind,
        namespace: res.namespace,
        name: res.name,
        nodeName: res.node_name || undefined,
      });
    } else if (mode === "describe") {
      setDrawerRawText("Running kubectl describe…");
      sendToBackend({
        op: "inspect",
        context: effectiveContext,
        kind: res.kind,
        namespace: res.namespace,
        name: res.name,
        yaml: false,
      });
    }
  }

  function openResourceByRef(kind: string, name: string, namespace?: string, crdName?: string) {
    const allRes = snapshot.resources || [];
    const { category, resourceKind } = resolveNavigableTargetCategory(kind, allRes, crdName);
    const crdMeta = resourceKind.startsWith("CR:")
      ? allRes.find((r) => r.kind === "CustomResourceDefinition" && r.name === resourceKind.slice(3))
      : undefined;
    const clusterScoped =
      CLUSTER_SCOPED_KINDS.has(kind) ||
      Boolean(crdMeta && (crdMeta.status || "").toLowerCase() === "cluster");
    const ns = clusterScoped ? "" : (namespace ?? snapshot.current_namespace ?? "");
    const existing =
      allRes.find(
        (r) =>
          (r.kind === resourceKind || r.kind === kind) &&
          r.name === name &&
          (clusterScoped || !ns || r.namespace === ns),
      ) ||
      drawerExtraPods.find((r) => (r.kind === resourceKind || r.kind === kind) && r.name === name && (!ns || r.namespace === ns)) ||
      drawerExtraResources.find((r) => (r.kind === resourceKind || r.kind === kind) && r.name === name && (!ns || r.namespace === ns));
    const target: ClusterResource = existing || {
      kind: resourceKind,
      name,
      namespace: ns,
      status: "Active",
      ready: "",
      age: "",
      detail: "",
      containers: [],
      ports: [],
      data_keys: [],
      container_states: [],
      cpu: "",
      memory: "",
      restarts: 0,
      controlled_by_kind: resourceKind.startsWith("CR:") ? kind : "",
      controlled_by_name: resourceKind.startsWith("CR:") ? resourceKind.slice(3) : "",
      pod_ip: "",
      host_ip: "",
      node_name: "",
      qos: "",
      labels: [],
    };

    // Open the target drawer first so `inspect-json` runs ahead of category pagination on large clusters.
    openResourceDrawer(target, "overview");

    if (category && category !== activeKindRef.current) {
      activeKindRef.current = category;
      setActiveKind(category);
      setSortCol(category === "CustomResourceDefinition" ? "crd_resource" : category === "Event" ? "age" : "name");
      setSortAsc(true);
      setCheckedRows({});
      setBulkDeleteConfirmOpen(false);
      setColMenuOpen(false);
      autoLoadTokenInFlightRef.current = "";
      setLoadingMore(false);
      const q = searchQuery.trim().toLowerCase();
      if (q && !name.toLowerCase().includes(q) && !ns.toLowerCase().includes(q)) {
        setSearchQuery("");
      }
      const parentGroup = SIDEBAR_TREE.find((g) => g.items?.some((i) => i.kind === category));
      if (parentGroup) {
        setExpandedGroups((prev) => ({ ...prev, [parentGroup.id]: true }));
      } else if (category.startsWith("CR:")) {
        setExpandedGroups((prev) => ({ ...prev, crd: true }));
      }
      setPageLoading(true);
      loadedLazyRef.current[category] = true;
      sendToBackend({ op: "load-category", category, limit: pageSize, pageIndex: 1 });
    }
  }

  function applyMcpNavigate(m: Record<string, any>) {
    if (typeof m.navId === "number") {
      if (m.navId <= lastMcpNavIdRef.current) return;
      lastMcpNavIdRef.current = m.navId;
    }

    const resSpec = m.resource && typeof m.resource === "object" ? m.resource : null;
    const rawCat =
      (typeof m.category === "string" && m.category.trim()) ||
      (resSpec && typeof resSpec.kind === "string" && resSpec.kind.trim()) ||
      "";
    const targetKind = rawCat || activeKind;

    if (typeof m.search === "string") {
      setSearchQuery(m.search);
    }

    if (rawCat) {
      const parentGroup = SIDEBAR_TREE.find((g) => g.items?.some((i) => i.kind === rawCat));
      if (parentGroup) {
        setExpandedGroups((prev) => ({ ...prev, [parentGroup.id]: true }));
      } else if (rawCat.startsWith("CR:")) {
        setExpandedGroups((prev) => ({ ...prev, crd: true }));
      }
    }

    const targetContext = typeof m.context === "string" && m.context.trim() ? m.context.trim() : "";
    const reqAllNs = typeof m.allNamespaces === "boolean" ? m.allNamespaces : undefined;
    const reqNamespaces = Array.isArray(m.namespaces)
      ? m.namespaces.map((n: unknown) => String(n).trim()).filter(Boolean)
      : undefined;

    if (targetContext && targetContext !== snapshot.current_context) {
      const entry = catalogList.find((c) => c.name === targetContext);
      const fallbackNs = (entry && entry.namespace) || "default";
      const nextAllNs = reqAllNs === true;
      const nextSelected =
        !nextAllNs && reqNamespaces && reqNamespaces.length > 0 ? reqNamespaces : [fallbackNs];
      const nextKind = rawCat || (activeKind === "ClusterCatalog" ? "Pod" : activeKind);
      loadedLazyRef.current = {};
      autoLoadTokenInFlightRef.current = "";
      setLoadingMore(false);
      setPageLoading(true);
      setClusterMenuOpen(false);
      setSelectedRowKey(null);
      setCheckedRows({});
      setBulkDeleteConfirmOpen(false);
      if (!resSpec) {
        setDrawerOpen(false);
        setDrawerJson(null);
      }
      activeKindRef.current = nextKind;
      setActiveKind(nextKind);
      snapshotContextRef.current = targetContext;
      setSnapshot((prev) => ({
        ...prev,
        current_context: targetContext,
        current_namespace: nextSelected[0] || fallbackNs,
        all_namespaces: nextAllNs,
        selected_namespaces: nextAllNs ? [] : nextSelected,
        namespaces: Array.from(new Set([...nextSelected, fallbackNs, "default", "kube-system"])),
      }));
      setBanner({ text: `Connecting to ${targetContext}…`, isError: false });
      inFlightNsSwitchRef.current = null;
      pendingNsScopeRef.current = null;
      sendToBackend({
        op: "set-context",
        context: targetContext,
        category: nextKind,
        limit: pageSize,
        allNamespaces: reqAllNs,
        namespaces: reqNamespaces,
      });
    } else if (reqAllNs === true || (reqNamespaces && reqNamespaces.length > 0)) {
      if (rawCat && rawCat !== activeKind) {
        activeKindRef.current = rawCat;
        setActiveKind(rawCat);
      }
      const nextScope =
        reqAllNs === true
          ? { allNamespaces: true, selectedNamespaces: [] }
          : { allNamespaces: false, selectedNamespaces: reqNamespaces || [snapshot.current_namespace || "default"] };
      applyNamespaceScopeOptimistically(nextScope, true);
    } else if (rawCat) {
      handleSelectKind(rawCat);
    }

    if (resSpec && typeof resSpec.kind === "string" && resSpec.kind.trim() && typeof resSpec.name === "string" && resSpec.name.trim()) {
      const rKind = resSpec.kind.trim();
      const rName = resSpec.name.trim();
      const rNs = typeof resSpec.namespace === "string" && resSpec.namespace.trim()
        ? resSpec.namespace.trim()
        : CLUSTER_SCOPED_KINDS.has(rKind)
          ? ""
          : (reqNamespaces?.[0] || snapshot.current_namespace || "default");
      const rMode =
        resSpec.drawerMode === "describe" || resSpec.drawerMode === "yaml"
          ? resSpec.drawerMode
          : "overview";
      const existing = (snapshot.resources || []).find(
        (r) => r.kind === rKind && r.name === rName && (CLUSTER_SCOPED_KINDS.has(rKind) || !rNs || r.namespace === rNs),
      );
      const target: ClusterResource = existing || {
        kind: rKind,
        name: rName,
        namespace: rNs,
        status: "Active",
        ready: "",
        age: "",
        detail: "",
        containers: [],
        ports: [],
        data_keys: [],
        container_states: [],
        cpu: "",
        memory: "",
        restarts: 0,
        controlled_by_kind: "",
        controlled_by_name: "",
        pod_ip: "",
        host_ip: "",
        node_name: "",
        qos: "",
        labels: [],
      };
      openResourceDrawer(target, rMode, targetContext || undefined);
    }
    void targetKind;
  }
  applyMcpNavigateRef.current = applyMcpNavigate;

  function renderContainerSquares(res: ClusterResource) {
    const rawStates: ContainerStateBadge[] =
      res.container_states && res.container_states.length > 0
        ? res.container_states
        : (res.containers || []).map((name) => ({
            name,
            state: res.status === "Succeeded" || res.status === "Completed" ? "terminated" : "running",
            ready: res.status === "Running",
            reason: res.status,
            is_init: false,
          }));
    const visibleStates = rawStates.filter((cs) => {
      if (cs.is_ephemeral) {
        return cs.state === "running" || cs.state === "waiting";
      }
      return true;
    });
    return (
      <div className="fl-container-squares">
        {visibleStates.map((cs, i) => {
          let cls = "running";
          if (cs.is_ephemeral && cs.state === "running") {
            cls = "ephemeral";
          } else if (cs.is_sidecar && cs.state === "running" && cs.ready) {
            cls = "sidecar";
          } else if (cs.state === "terminated") {
            cls =
              cs.reason === "Completed" || cs.exit_code === 0 || res.status === "Succeeded"
                ? "completed"
                : "failed";
          } else if (cs.state === "waiting") {
            cls = "waiting";
          } else if (!cs.ready) {
            cls = "waiting";
          }
          const parts: string[] = [cs.state];
          if (cs.is_ephemeral) {
            parts.push("ephemeral");
          } else if (cs.is_sidecar) {
            parts.push("init");
            if (cs.ready) parts.push("ready");
            parts.push("sidecar");
          } else if (cs.is_init) {
            parts.push("init");
            if (cs.ready) parts.push("ready");
          } else if (cs.ready) {
            parts.push("ready");
          }
          let statusText = parts.join(", ");
          if (cs.state === "terminated") {
            const termReason = cs.reason || (cs.exit_code === 0 ? "Completed" : "Error");
            const codeSuffix = cs.exit_code !== undefined && cs.exit_code !== null ? ` (exit code: ${cs.exit_code})` : "";
            statusText += ` - ${termReason}${codeSuffix}`;
          } else if (cs.reason && cs.state !== "running") {
            statusText += ` (${cs.reason})`;
          }
          return (
            <span
              key={`${cs.name}-${i}`}
              className={`fl-csq ${cls}`}
              onMouseEnter={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setCsqTooltip({
                  name: cs.name,
                  statusText,
                  statusCls: cls,
                  startedAt: cs.started_at || undefined,
                  finishedAt: cs.finished_at || undefined,
                  reason: cs.state === "terminated" ? cs.reason || "Completed" : undefined,
                  exitCode: cs.state === "terminated" ? (cs.exit_code ?? 0) : undefined,
                  containerId: cs.state === "terminated" ? cs.container_id || undefined : undefined,
                  x: r.left + r.width / 2,
                  y: r.bottom + 6,
                });
              }}
              onMouseLeave={() => setCsqTooltip(null)}
            />
          );
        })}
      </div>
    );
  }

  function renderPodCell(res: ClusterResource, colId: string) {
    switch (colId) {
      case "name":
        return <button className="fl-resource-name" type="button">{res.name}</button>;
      case "warning": {
        const hasWarn = (res.restarts ?? 0) > 0 || statusClass(res.status) !== "ok";
        return hasWarn ? (
          <span style={{ color: "var(--fl-orange)" }} title={`Status: ${res.status}, Restarts: ${res.restarts ?? 0}`}>
            ⚠
          </span>
        ) : null;
      }
      case "namespace":
        return (
          <span
            className="fl-link-teal"
            onClick={(e) => {
              e.stopPropagation();
              if (res.namespace) handleSelectNamespace(res.namespace);
            }}
          >
            {res.namespace || "default"}
          </span>
        );
      case "containers":
        return renderContainerSquares(res);
      case "cpu":
        return <span>{res.cpu || "N/A"}</span>;
      case "memory":
        return <span>{res.memory || "N/A"}</span>;
      case "restarts":
        return <span>{res.restarts ?? 0}</span>;
      case "controlled_by":
        return res.controlled_by_kind ? (
          <span
            className="fl-link-teal"
            title={`${res.controlled_by_kind}/${res.controlled_by_name || ""}`}
            onClick={(e) => {
              e.stopPropagation();
              if (res.controlled_by_kind && res.controlled_by_name) {
                openResourceByRef(res.controlled_by_kind, res.controlled_by_name, res.namespace);
              }
            }}
          >
            {res.controlled_by_kind}
          </span>
        ) : (
          <span style={{ color: "var(--fl-fg-muted)" }}>-</span>
        );
      case "ip":
        return <span>{res.pod_ip || "-"}</span>;
      case "node":
        return (
          <span
            className="fl-link-teal"
            onClick={(e) => {
              e.stopPropagation();
              if (res.node_name) handleSelectKind("Node");
            }}
          >
            {res.node_name || "-"}
          </span>
        );
      case "qos":
        return <span>{res.qos || "-"}</span>;
      case "age":
        return <span>{formatCompactAge(res.age)}</span>;
      case "status": {
        const displayStatus = res.status === "Completed" ? "Succeeded" : res.status;
        return <span className={`fl-status-text ${statusClass(displayStatus)}`}>{displayStatus}</span>;
      }
      case "node_cpu": {
        const parsed = parseNodeMetricRatio(res.cpu, "cpu");
        if (!parsed) return <span>N/A</span>;
        const tip = parsed.hasUsage
          ? `CPU: ${parsed.pct.toFixed(1)}% (${parsed.usedText} / ${parsed.totalText} cores)`
          : nodeMetricsMeta.topUnavailable
            ? `CPU: live usage unavailable (metrics.k8s.io unavailable; allocatable: ${parsed.totalText} cores)`
            : nodeMetricsMeta.loading
              ? `CPU: loading live usage… (allocatable: ${parsed.totalText} cores)`
              : `CPU: live usage unavailable (allocatable: ${parsed.totalText} cores)`;
        return (
          <div className="fl-node-metric-cell" title={tip}>
            <div className="fl-line-progress">
              <div
                className="fl-line-progress-fill"
                style={{ width: `${parsed.hasUsage && parsed.pct > 0 ? Math.max(3, parsed.pct) : 0}%`, background: "#326ce5" }}
              />
            </div>
            <div className="fl-node-metric-text">
              <span className={parsed.hasUsage ? undefined : "fl-node-metric-muted"}>
                {`${parsed.usedText} / ${parsed.totalText}`}
              </span>
            </div>
          </div>
        );
      }
      case "node_memory": {
        const parsed = parseNodeMetricRatio(res.memory, "bytes");
        if (!parsed) return <span>N/A</span>;
        const tip = parsed.hasUsage
          ? `Memory: ${parsed.pct.toFixed(1)}% (${parsed.usedText} / ${parsed.totalText})`
          : nodeMetricsMeta.topUnavailable
            ? `Memory: live usage unavailable (metrics.k8s.io unavailable; allocatable: ${parsed.totalText})`
            : nodeMetricsMeta.loading
              ? `Memory: loading live usage… (allocatable: ${parsed.totalText})`
              : `Memory: live usage unavailable (allocatable: ${parsed.totalText})`;
        return (
          <div className="fl-node-metric-cell" title={tip}>
            <div className="fl-line-progress">
              <div
                className="fl-line-progress-fill"
                style={{ width: `${parsed.hasUsage && parsed.pct > 0 ? Math.max(3, parsed.pct) : 0}%`, background: "#c94bce" }}
              />
            </div>
            <div className="fl-node-metric-text">
              <span className={parsed.hasUsage ? undefined : "fl-node-metric-muted"}>
                {`${parsed.usedText} / ${parsed.totalText}`}
              </span>
            </div>
          </div>
        );
      }
      case "node_disk": {
        const parsed = parseNodeMetricRatio(res.disk, "bytes");
        const tip = formatNodeDiskTooltip(res, nodeMetricsMeta);
        if (!parsed) return <span title={tip}>N/A</span>;
        const extraVols = res.disk_volumes && res.disk_volumes.length > 1 ? res.disk_volumes.length - 1 : 0;
        const barColor = getDiskSeverityColor(parsed.pct);
        return (
          <div className="fl-node-metric-cell" title={tip}>
            <div className="fl-line-progress">
              <div
                className="fl-line-progress-fill"
                style={{
                  width: `${parsed.hasUsage && parsed.pct > 0 ? Math.max(3, parsed.pct) : 0}%`,
                  background: barColor,
                }}
              />
            </div>
            <div className="fl-node-metric-text">
              <span className={parsed.hasUsage ? undefined : "fl-node-metric-muted"}>
                {`${parsed.usedText} / ${parsed.totalText}`}
              </span>
              {extraVols > 0 && <span className="fl-disk-multi-badge">{`+${extraVols}`}</span>}
            </div>
          </div>
        );
      }
      case "node_roles":
        return <span>{res.host_ip || ""}</span>;
      case "node_taints":
        return (
          <span title={(res.containers || []).join("\n")}>
            {res.restarts ?? (res.containers ? res.containers.length : 0)}
          </span>
        );
      case "node_version":
        return <span>{res.ready || "-"}</span>;
      case "node_ip":
        return <span>{res.pod_ip || res.detail || "-"}</span>;
      case "node_schedulable": {
        const val = res.qos || (res.status.includes("SchedulingDisabled") ? "False" : "True");
        return <span className={`fl-sched-badge ${val === "False" ? "false" : "true"}`}>{val}</span>;
      }
      case "node_conditions":
        return <span className={`fl-status-text ${statusClass(res.status)}`}>{res.status}</span>;
      case "node_instance":
        return <span>{res.controlled_by_kind || "-"}</span>;
      case "node_group":
        return <span>{res.controlled_by_name || "-"}</span>;
      case "node_kernel":
        return <span>{res.node_name || "-"}</span>;
      case "wl_ready":
      case "wl_ready_cnt":
      case "wl_updated":
      case "wl_available": {
        const [rdy] = (res.ready || "0/0").split("/");
        return <span>{rdy || "0"}</span>;
      }
      case "wl_desired": {
        const parts = (res.ready || "0/0").split("/");
        return <span>{parts[1] ?? parts[0] ?? "0"}</span>;
      }
      case "wl_conditions":
        return (
          <div style={{ display: "flex", gap: 8 }}>
            {res.status === "Ready" ? (
              <>
                <span className="fl-status-text ok">Available</span>
                <span style={{ color: "#1976d2", fontWeight: 500 }}>Progressing</span>
              </>
            ) : (
              <span className={`fl-status-text ${statusClass(res.status)}`}>{res.status}</span>
            )}
          </div>
        );
      case "cj_suspend":
        return <span className="fl-chip">{res.status === "Suspended" ? "True" : "False"}</span>;
      case "svc_type":
        return <span>{res.status}</span>;
      case "svc_status":
        return <span className="fl-status-text ok">Active</span>;
      case "cm_keys":
        return (
          <span>{(res.data_keys && res.data_keys.length > 0 ? res.data_keys.join(", ") : res.detail) || "-"}</span>
        );
      case "ns_labels":
        return (
          <div className="fl-chips">
            {(res.labels || []).slice(0, 3).map((l) => (
              <span key={l} className="fl-chip">
                {l}
              </span>
            ))}
          </div>
        );
      case "ready":
        return <span>{res.ready}</span>;
      case "detail":
        return <span>{res.detail}</span>;
      case "crd_resource": {
        const label = res.controlled_by_kind || res.name;
        return (
          <span
            className="fl-link-teal"
            title={`View ${label} instances (${res.name})`}
            onClick={(e) => {
              e.stopPropagation();
              handleSelectKind(`CR:${res.name}`);
            }}
          >
            {label}
          </span>
        );
      }
      default:
        return null;
    }
  }

  // Group discovered CustomResourceDefinitions by API group (e.g. argoproj.io -> [Application, ApplicationSet, AppProject])
  const crdGroups = useMemo(() => {
    const map = new Map<string, Array<{ crdName: string; kindLabel: string; targetKind: string }>>();
    for (const r of snapshot.resources || []) {
      if (r.kind !== "CustomResourceDefinition") continue;
      const group = r.detail || r.name.split(".").slice(1).join(".") || "custom";
      const kindLabel = r.controlled_by_kind || r.name.split(".")[0] || r.name;
      const list = map.get(group) || [];
      list.push({ crdName: r.name, kindLabel, targetKind: `CR:${r.name}` });
      map.set(group, list);
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([group, items]) => ({
        group,
        items: items.sort((a, b) => a.kindLabel.localeCompare(b.kindLabel)),
      }));
  }, [snapshot.resources]);

  // Active group for top horizontal sibling tabs
  const activeGroup = useMemo(() => {
    if (activeKind.startsWith("CR:")) {
      const foundCrdGroup = crdGroups.find((cg) => cg.items.some((i) => i.targetKind === activeKind));
      if (foundCrdGroup) {
        return {
          id: `crd-${foundCrdGroup.group}`,
          label: foundCrdGroup.group,
          items: foundCrdGroup.items.map((i) => ({ kind: i.targetKind, label: i.kindLabel })),
        };
      }
    }
    return SIDEBAR_TREE.find((g) => g.items?.some((i) => i.kind === activeKind)) || null;
  }, [activeKind, crdGroups]);

  const currentViewLabel = useMemo(() => {
    if (activeKind.startsWith("CR:")) {
      for (const cg of crdGroups) {
        const hit = cg.items.find((i) => i.targetKind === activeKind);
        if (hit) return hit.kindLabel;
      }
      return activeKind.slice(3);
    }
    for (const g of SIDEBAR_TREE) {
      if (g.leafKind === activeKind) return g.label;
      const found = g.items?.find((i) => i.kind === activeKind);
      if (found) return found.label;
    }
    return activeKind;
  }, [activeKind, crdGroups]);

  return (
    <div
      className="fl-shell"
      onClick={() => {
        setColMenuOpen(false);
        setClusterMenuOpen(false);
        setNsMenuOpen(false);
        setHotbarContextMenu(null);
        setRowActionMenu(null);
        if (!drawerResizeJustEndedRef.current) {
          setDrawerOpen(false);
        }
      }}
    >
      {/* Far-left Freelens Hotbar rail */}
      <div className="fl-hotbar">
        <div
          className={`fl-hb-item ${activeKind === "ClusterCatalog" ? "active" : ""}`}
          style={{ background: "#326ce5" }}
          title={`Cluster Catalog (${catalogList.length} clusters)`}
          onClick={() => handleSelectKind("ClusterCatalog")}
        >
          ALL
        </div>
        {hotbarItems.map((c) => {
          const isConnected = c.name === snapshot.current_context;
          const isCur = isConnected && activeKind !== "ClusterCatalog";
          const isDragging = hbDrag?.dragged === c.name;
          const isDropBefore = hbDrag && hbDrag.over === c.name && hbDrag.dragged !== c.name && hbDrag.pos === "before";
          const isDropAfter = hbDrag && hbDrag.over === c.name && hbDrag.dragged !== c.name && hbDrag.pos === "after";
          return (
            <div
              key={c.name}
              data-hotbar-name={c.name}
              className={`fl-hb-item ${isCur ? "active" : ""} ${isDragging ? "dragging" : ""} ${isDropBefore ? "drop-before" : ""} ${isDropAfter ? "drop-after" : ""}`}
              style={{ background: avatarColor(c.name) }}
              title={`${c.name} (${c.namespace || "default"}) — Drag to reorder • Right-click for options`}
              onMouseDown={(e) => startHotbarMouseDrag(e, c.name)}
              onClick={() => {
                if (hbDragJustEndedRef.current) return;
                handleSwitchContext(c.name, activeKind === "ClusterCatalog" ? "Pod" : activeKind);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setHotbarContextMenu({
                  name: c.name,
                  x: e.clientX,
                  y: e.clientY,
                });
              }}
            >
              {isConnected && <span className="fl-hb-online-dot" />}
              <span>{shortBadge(c)}</span>
              <span className="fl-hb-k8s-wheel" aria-hidden="true">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                  <path d="m22.1 14.3c-.1 0-.1 0 0 0-.1 0-.1 0-.2 0s-.3 0-.4 0-.1 0-.2 0c-.4 0-.8-.1-1.1-.2-.1-.1-.2-.1-.2-.2l-.3-.1c.1-.9.1-1.9-.1-2.8-.3-1.1-.6-2-1.2-2.8l.2-.2c0-.1 0-.2.1-.3.3-.3.6-.4.9-.7.1 0 .1-.1.2-.1.1-.1.2-.1.3-.2 0 0 .1 0 .1-.1.3-.2.3-.6.1-.9-.1-.1-.3-.2-.5-.2s-.3.1-.4.2-.1.1-.1.1c-.1.1-.2.2-.3.3 0 0-.1.1-.1.1-.3.3-.5.5-.8.7 0 .1 0 .1-.1.1h-.1l-.2.2c-.3-.3-.5-.5-.8-.8-1.2-.9-2.7-1.5-4.2-1.7v-.3c-.1-.1-.1-.1-.2-.3 0-.3 0-.7.1-1.1 0-.1 0-.1 0-.2s0-.2.1-.4v-.1c0-.4-.3-.7-.6-.7-.2 0-.3.1-.4.2s-.2.3-.2.5v.1c0 .1 0 .3.1.4v.2c0 .4.1.8.1 1.1 0 .1-.1.2-.2.3v.3c-.4 0-.7.1-1.1.2-1.8.3-3.1 1.1-4.2 2.2l-.2-.2h-.1c-.1 0-.1 0-.2-.1-.3-.1-.6-.3-.8-.6s-.1-.1-.1-.1c-.2-.2-.2-.3-.3-.4 0 0-.1 0-.1-.1-.2-.1-.4-.1-.5-.1-.2 0-.4.1-.5.2-.2.2-.1.6.2.9s.1.1.1.1c.1.1.2.1.3.2.1 0 .1.1.2.1.4.2.7.4.9.6.1.1.1.2.1.3l.2.2c0 .1-.1.1-.1.2-1 1.6-1.4 3.5-1.1 5.3l-.3.1c0 .1-.1.2-.2.2-.3.1-.7.2-1.1.2-.1 0-.1 0-.2 0s-.2 0-.4 0h-.1s0 0-.1 0c-.4.1-.6.4-.5.7s.3.5.6.5h.2.1c.1 0 .2-.1.4-.1.1 0 .1-.1.2-.1.4-.1.7-.3 1-.3.1 0 .2.1.3.1h.3c.5 1.5 1.4 2.8 2.6 3.8.3.2.6.4.9.6l-.1.3c0 .1.1.2 0 .3-.1.3-.3.6-.5.9 0 .1-.1.1-.1.2-.1.1-.1.2-.2.3 0 0 0 .1-.1.1-.2.3 0 .7.3.9.1 0 .2.1.2.1.2 0 .5-.2.6-.4s0-.1.1-.1c.1-.1.1-.2.1-.4 0-.1 0-.1.1-.2.1-.4.2-.7.4-1 .2-.1.3-.1.3-.2l.1-.3c.9.3 1.8.5 2.8.5.6 0 1.2-.1 1.7-.2.4-.1.7-.2 1-.3l.1.2c.1 0 .2.1.3.2.2.3.3.6.4 1 0 .1 0 .1.1.2 0 .1.1.2.1.4 0 0 0 .1.1.1.1.2.4.4.6.4.1 0 .2 0 .2-.1.1-.1.3-.2.3-.4s0-.3 0-.5 0-.1-.1-.1c-.1-.1-.1-.2-.2-.3 0-.1-.1-.1-.1-.2-.2-.3-.4-.6-.5-.9 0-.1 0-.2 0-.3l.1-.2c1.1-.6 2-1.5 2.6-2.6.4-.6.6-1.2.8-1.8h.2c.1 0 .1-.1.3-.1.3 0 .7.2 1 .3.1 0 .1.1.2.1.1.1.2.1.4.1h.1.1.2c.3 0 .6-.2.6-.5.1-.1-.1-.4-.4-.5zm-9.3-1-.9.4-.9-.4-.2-.9.6-.8h1l.6.8zm5.2-2.1c.2.7.2 1.4.1 2l-3.1-.9c-.3-.1-.4-.4-.4-.6 0-.1.1-.2.1-.2l2.4-2.2c.5.6.7 1.2.9 1.9zm-1.7-3.1-2.6 1.9c-.2.1-.5.1-.7-.1-.1-.1-.1-.1-.1-.2l-.2-3.3c1.4.1 2.6.7 3.6 1.7zm-5.8-1.7c.2 0 .4-.1.6-.1l-.2 3.2c0 .3-.2.5-.5.5-.1 0-.2 0-.2-.1l-2.7-1.8c.8-.8 1.8-1.4 3-1.7zm-4 2.9 2.4 2.1c.2.2.2.5.1.7-.1.1-.1.1-.2.2l-3.1.9c-.2-1.3.1-2.7.8-3.9zm-.5 5.4 3.2-.5c.3 0 .5.2.6.4v.3l-1.2 2.9c-1.2-.6-2.1-1.8-2.6-3.1zm7.3 4c-.5.1-.9.2-1.4.2-.7 0-1.4-.1-2-.3l1.6-2.9c.2-.2.4-.3.6-.1.1.1.2.1.2.2l1.5 2.8c-.1 0-.3.1-.5.1zm3.9-2.8c-.5.8-1.2 1.4-1.9 1.9l-1.3-3c-.1-.2 0-.5.3-.6.1 0 .2-.1.3-.1l3.2.5c-.1.5-.3.9-.6 1.3z" />
                </svg>
              </span>
            </div>
          );
        })}
      </div>

      {hotbarContextMenu && (
        <div
          className="fl-hb-context-menu"
          style={{
            top: Math.min(window.innerHeight - 130, Math.max(8, hotbarContextMenu.y)),
            left: Math.max(54, hotbarContextMenu.x),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            className="fl-hb-context-item"
            onClick={() => {
              removeClusterFromHotbar(hotbarContextMenu.name);
              setHotbarContextMenu(null);
            }}
          >
            Remove from Hotbar
          </div>
          {hotbarContextMenu.name === snapshot.current_context && (
            <div
              className="fl-hb-context-item"
              onClick={() => {
                setHotbarContextMenu(null);
                handleSelectKind("ClusterCatalog");
              }}
            >
              Disconnect
            </div>
          )}
        </div>
      )}

      {/* Left Collapsible Sidebar */}
      <div className="fl-sidebar" style={{ width: sidebarWidth }}>
        {/* Top Cluster Header (Screenshot 2: [FPG] falcon-phx-ga v) */}
        <div
          className="fl-cluster-header"
          onClick={(e) => {
            e.stopPropagation();
            setClusterMenuOpen((v) => !v);
          }}
        >
          <span className="fl-cluster-badge" style={{ background: avatarColor(activeClusterInfo.name) }}>
            {shortBadge(activeClusterInfo)}
          </span>
          <span className="fl-cluster-title" title={activeClusterInfo.name}>
            {activeClusterInfo.name || "Select Cluster"}
          </span>
          <span style={{ fontSize: 11, opacity: 0.7 }}>▾</span>
        </div>

        {clusterMenuOpen && (
          <div className="fl-cluster-dropdown" onClick={(e) => e.stopPropagation()}>
            {catalogList.map((c) => (
              <div
                key={c.name}
                className={`fl-cluster-opt ${c.name === snapshot.current_context ? "active" : ""}`}
                onClick={() => handleSwitchContext(c.name)}
              >
                <span
                  className="fl-cluster-badge"
                  style={{ width: 22, height: 22, fontSize: 9, background: avatarColor(c.name) }}
                >
                  {shortBadge(c)}
                </span>
                <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {c.name}
                </span>
                {c.version && <span style={{ fontSize: 10, color: "var(--fl-fg-muted)" }}>{c.version}</span>}
              </div>
            ))}
          </div>
        )}

        {/* Collapsible Resource Category Tree */}
        <div className="fl-nav-tree">
          {SIDEBAR_TREE.map((group) => {
            const isLeaf = Boolean(group.leafKind);
            const isExpanded = Boolean(expandedGroups[group.id]);
            const containsActive = isLeaf
              ? group.leafKind === activeKind
              : Boolean(group.items?.some((i) => i.kind === activeKind)) ||
                (group.id === "crd" && activeKind.startsWith("CR:"));

            return (
              <div key={group.id}>
                <div
                  className={`fl-tree-group-header ${
                    !isLeaf && containsActive ? "active-group" : isLeaf && containsActive ? "active-leaf" : ""
                  }`}
                  onClick={() => {
                    if (group.leafKind) {
                      handleSelectKind(group.leafKind);
                    } else {
                      const nextExpanded = !expandedGroups[group.id];
                      setExpandedGroups((prev) => ({ ...prev, [group.id]: nextExpanded }));
                      if (
                        group.id === "crd" &&
                        nextExpanded &&
                        !(snapshot.resources || []).some((r) => r.kind === "CustomResourceDefinition")
                      ) {
                        sendToBackend({ op: "load-category", category: "CustomResourceDefinition" });
                      }
                    }
                  }}
                >
                  <span className="fl-tree-icon">
                    <SidebarIcon id={group.id} />
                  </span>
                  <span className="fl-tree-label">{group.label}</span>
                  {!isLeaf && (
                    <span className="fl-tree-chevron">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        {isExpanded ? (
                          <path d="M12 8l-6 6 1.41 1.41L12 10.83l4.59 4.58L18 14z" />
                        ) : (
                          <path d="M16.59 8.59L12 13.17 7.41 8.59 6 10l6 6 6-6z" />
                        )}
                      </svg>
                    </span>
                  )}
                </div>
                {!isLeaf && isExpanded && group.items && (
                  <div className="fl-tree-children">
                    {group.items.map((item) => {
                      const isItemActive = item.kind === activeKind;
                      return (
                        <div
                          key={`${group.id}-${item.kind}`}
                          className={`fl-tree-child ${isItemActive ? "active" : ""}`}
                          onClick={() => handleSelectKind(item.kind)}
                        >
                          <span>{item.label}</span>
                        </div>
                      );
                    })}
                    {group.id === "crd" &&
                      crdGroups.map((cg) => {
                        const grpKey = `crd-group:${cg.group}`;
                        const grpOpen = Boolean(expandedGroups[grpKey]);
                        const grpHasActive = cg.items.some((i) => i.targetKind === activeKind);
                        return (
                          <div key={grpKey}>
                            <div
                              className={`fl-tree-child ${grpHasActive ? "active" : ""}`}
                              style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}
                              onClick={() => setExpandedGroups((prev) => ({ ...prev, [grpKey]: !prev[grpKey] }))}
                            >
                              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {cg.group}
                              </span>
                              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                {grpOpen ? (
                                  <path d="M12 8l-6 6 1.41 1.41L12 10.83l4.59 4.58L18 14z" />
                                ) : (
                                  <path d="M16.59 8.59L12 13.17 7.41 8.59 6 10l6 6 6-6z" />
                                )}
                              </svg>
                            </div>
                            {grpOpen &&
                              cg.items.map((crItem) => {
                                const isCrActive = crItem.targetKind === activeKind;
                                return (
                                  <div
                                    key={crItem.targetKind}
                                    className={`fl-tree-child ${isCrActive ? "active" : ""}`}
                                    style={{ paddingLeft: 48 }}
                                    onClick={() => handleSelectKind(crItem.targetKind)}
                                  >
                                    <span>{crItem.kindLabel}</span>
                                  </div>
                                );
                              })}
                          </div>
                        );
                      })}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="fl-sidebar-resizer" onMouseDown={startSidebarResize} />
      </div>

      {/* Right Main Area */}
      <div className="fl-main">
        {/* Top Horizontal Sibling Tabs (Screenshot 2: Overview | Pods | Deployments | Daemon Sets | ...) */}
        {activeGroup && activeGroup.items && (
          <div className="fl-top-tabs">
            {activeGroup.items.map((item) => (
              <div
                key={item.kind}
                className={`fl-top-tab ${item.kind === activeKind ? "active" : ""}`}
                onClick={() => handleSelectKind(item.kind)}
              >
                {item.label}
              </div>
            ))}
          </div>
        )}

        {banner && (
          <div className={`fl-banner ${banner.isError ? "error" : ""}`}>
            <span className="fl-banner-text">{banner.text}</span>
            <button
              className="fl-banner-dismiss"
              title="Dismiss"
              aria-label="Dismiss"
              onClick={() => setBanner(null)}
            >
              ✕
            </button>
          </div>
        )}

        <div className="fl-workspace-body">
          {/* Subheader Bar: Pods | 2 items | Namespace: dengliu v | Search Pods... */}
          <div className="fl-subheader">
          <div className="fl-subheader-title">{currentViewLabel}</div>
          <div className="fl-subheader-count">
            {activeKind === "ClusterCatalog"
              ? `${catalogList.length.toLocaleString()} items`
              : activeKind === "Workspace"
                ? searchQuery.trim()
                  ? `${filteredWorkspace.length.toLocaleString()} of ${workspace.length.toLocaleString()} items`
                  : `${workspace.length.toLocaleString()} items`
                : activeKind === "HelmRelease"
                  ? `${filteredResources.length.toLocaleString()} items`
                  : activeKind === "ClusterOverview" || activeKind === "WorkloadsOverview"
                    ? ""
                    : paginationStatus.subheaderText}
            {activeCategoryWatchEligible && categoryWatching && (
              <span
                className="fl-watch-pill"
                title="Live Kubernetes watch stream active (sub-second ADDED / MODIFIED / DELETED updates)"
              >
                <span className="fl-watch-dot" />
                Live
              </span>
            )}
          </div>
          <div className="fl-subheader-controls">
            {activeKind !== "ClusterCatalog" &&
              activeKind !== "Workspace" &&
              activeKind !== "Node" &&
              activeKind !== "Namespace" && (
                <div className="fl-ns-picker-wrap" onClick={(e) => e.stopPropagation()}>
                  <button
                    className="fl-ns-picker-btn"
                    title={nsButtonDisplay.tooltip}
                    onClick={() => {
                      if (!nsMenuOpen && allAvailableNamespaces.length <= 3) {
                        sendToBackend({ op: "sync-cluster", context: snapshot.current_context });
                      }
                      setNsMenuOpen((v) => !v);
                    }}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {nsButtonDisplay.label}
                    </span>
                    <span style={{ fontSize: 11, opacity: 0.7 }}>▾</span>
                  </button>
                  {nsMenuOpen && (
                    <div className="fl-ns-popover">
                      <input
                        className="fl-ns-search"
                        type="text"
                        placeholder={`Filter ${allAvailableNamespaces.length.toLocaleString()} namespaces…`}
                        spellCheck={false}
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="off"
                        value={nsSearch}
                        onChange={(e) => {
                          setNsSearch(e.target.value);
                          setNsScrollTop(0);
                          if (nsListRef.current) nsListRef.current.scrollTop = 0;
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Escape" || e.key === "Enter") {
                            e.stopPropagation();
                            setNsMenuOpen(false);
                          }
                        }}
                        autoFocus
                      />
                      <div className="fl-ns-pinned">
                        <div
                          className={`fl-ns-opt ${snapshot.all_namespaces ? "active" : ""}`}
                          onClick={() => {
                            setNsMenuOpen(false);
                            setNsSearch("");
                            handleSelectNamespace("__ALL__");
                          }}
                        >
                          <span className="fl-ns-opt-main">
                            <span className={`fl-ns-check ${snapshot.all_namespaces ? "checked" : ""}`}>
                              {snapshot.all_namespaces ? "✓" : ""}
                            </span>
                            <span className="fl-ns-opt-label">All Namespaces</span>
                          </span>
                        </div>
                        {!snapshot.all_namespaces && selectedNamespaces.length > 1 && (
                          <div className="fl-ns-chips-bar">
                            <div className="fl-ns-chips-scroll">
                              {selectedNamespaces.map((ns) => (
                                <button
                                  key={ns}
                                  type="button"
                                  className="fl-ns-chip"
                                  title={`Remove ${ns}`}
                                  onClick={() => handleToggleNamespace(ns)}
                                >
                                  <span className="fl-ns-chip-text">{ns}</span>
                                  <span aria-hidden="true">×</span>
                                </button>
                              ))}
                            </div>
                            <button
                              type="button"
                              className="fl-ns-clear-btn"
                              title="Reset to All Namespaces"
                              onClick={() => {
                                setNsMenuOpen(false);
                                setNsSearch("");
                                handleSelectNamespace("__ALL__");
                              }}
                            >
                              All
                            </button>
                          </div>
                        )}
                      </div>
                      <div
                        ref={nsListRef}
                        className="fl-ns-list"
                        onScroll={(e) => setNsScrollTop(e.currentTarget.scrollTop)}
                      >
                        {nsVirtualWin.topPadPx > 0 && (
                          <div style={{ height: nsVirtualWin.topPadPx }} aria-hidden="true" />
                        )}
                        {visibleNamespaces.map((ns) => {
                          const isSelected = !snapshot.all_namespaces && selectedNamespaceSet.has(ns);
                          return (
                            <div
                              key={ns}
                              className={`fl-ns-opt ${isSelected ? "active" : ""}`}
                              title={ns}
                              onClick={(e) => {
                                if (e.metaKey || e.ctrlKey) {
                                  setNsMenuOpen(false);
                                  setNsSearch("");
                                  handleSelectNamespace(ns);
                                  return;
                                }
                                handleToggleNamespace(ns);
                              }}
                            >
                              <span className="fl-ns-opt-main">
                                <span className={`fl-ns-check ${isSelected ? "checked" : ""}`}>
                                  {isSelected ? "✓" : ""}
                                </span>
                                <span className="fl-ns-opt-label">{ns}</span>
                              </span>
                              <button
                                type="button"
                                className="fl-ns-only-btn"
                                title={`Select only ${ns}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setNsMenuOpen(false);
                                  setNsSearch("");
                                  handleSelectNamespace(ns);
                                }}
                              >
                                only
                              </button>
                            </div>
                          );
                        })}
                        {nsVirtualWin.bottomPadPx > 0 && (
                          <div style={{ height: nsVirtualWin.bottomPadPx }} aria-hidden="true" />
                        )}
                      </div>
                      <div className="fl-ns-footer">
                        {nsSearch.trim()
                          ? `${matchingNamespaces.length.toLocaleString()} of ${allAvailableNamespaces.length.toLocaleString()} (${
                              snapshot.all_namespaces ? "all" : `${selectedNamespaces.length} selected`
                            })`
                          : `${allAvailableNamespaces.length.toLocaleString()} namespaces · ${
                              snapshot.all_namespaces ? "all selected" : `${selectedNamespaces.length} selected`
                            } (click to toggle)`}
                      </div>
                    </div>
                  )}
                </div>
              )}
            <div className="fl-search-wrap">
              <input
                className="fl-search-box"
                type="text"
                placeholder={`Search ${currentViewLabel}...`}
                spellCheck={false}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && shouldRunClusterGroundTruthSearch(activeKind, searchQuery, activePageInfo)) {
                    e.preventDefault();
                    triggerGroundTruthSearch(searchQuery.trim(), true);
                  } else if (e.key === "Escape" && searchQuery) {
                    e.preventDefault();
                    setSearchQuery("");
                  }
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="fl-search-clear-btn"
                  aria-label="Clear search"
                  title="Clear search (Esc)"
                  onClick={() => setSearchQuery("")}
                >
                  ×
                </button>
              )}
              <span className="fl-search-icon">
                {activeRemoteSearch?.loading ? (
                  <span className="fl-search-spinner" aria-hidden="true" />
                ) : (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z" />
                  </svg>
                )}
              </span>
            </div>
            <button
              className="fl-icon-btn"
              title="Refresh"
              onClick={() => {
                setBanner({ text: `Refreshing ${currentViewLabel}…`, isError: false });
                autoLoadTokenInFlightRef.current = "";
                setLoadingMore(false);
                setPageLoading(true);
                resetScrollToTop();
                if (activeKind === "Node") {
                  nodeMetricsInFlightRef.current = 0;
                  nodeMetricsForceRef.current = true;
                  nodeMetricsRequestedRef.current.clear();
                  nodeTopRequestedAtRef.current = { context: "", at: 0 };
                  setNodeMetricsMeta({ topUnavailable: false, nodesProxyForbidden: false, loading: true });
                  setNodeMetricsTrigger((n) => (n + 1) % 1_000_000);
                }
                sendToBackend({ op: "load-category", category: activeKind, limit: pageSize, pageIndex: 1 });
                sendToBackend({ op: "sync-cluster", context: snapshot.current_context });
                if (shouldRunClusterGroundTruthSearch(activeKind, searchQuery, activePageInfo)) {
                  triggerGroundTruthSearch(searchQuery.trim(), true);
                }
              }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M17.65 6.35A7.958 7.958 0 0 0 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0 1 12 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z" />
              </svg>
            </button>
            {!isOverview && (
              <div className="fl-columns-control" onClick={e => e.stopPropagation()}
                onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setColMenuOpen(false); }}
                onKeyDown={e => {
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    setColMenuOpen(false);
                    columnsButton.current?.focus();
                  }
                }}>
                <button ref={columnsButton} type="button" className="fl-icon-btn" title="Customize table columns"
                  aria-label="Customize table columns" aria-expanded={colMenuOpen}
                  onClick={() => { setRowActionMenu(null); setColMenuOpen(v => !v); }}>
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
                    <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" /><path d="M6 3v10m4-10v10" />
                  </svg>
                </button>
                {colMenuOpen && (
                  <div className="fl-col-popover" role="group" aria-label="Table columns">
                    {orderedCols.map((col, idx) => {
                      const checked = visibleCols.includes(col);
                      return (
                        <div key={col.id} className="fl-col-popover-row">
                          <label title={col === pinned ? "Pinned column" : undefined}>
                            <input type="checkbox" checked={checked} disabled={col === pinned}
                              onChange={() => saveLayout({ ...layout, visible: { ...layout.visible, [col.id]: !checked } })} />
                            {col.label}
                          </label>
                          <span className="fl-col-move-btns">
                            <button className="fl-col-move-btn" aria-label={`Move ${col.label} left`}
                              title="Move column left" disabled={idx <= 1} onClick={() => moveColumn(col.id, -1)}>↑</button>
                            <button className="fl-col-move-btn" aria-label={`Move ${col.label} right`}
                              title="Move column right" disabled={idx === 0 || idx === orderedCols.length - 1}
                              onClick={() => moveColumn(col.id, 1)}>↓</button>
                          </span>
                        </div>
                      );
                    })}
                    {hasManualWidths && (
                      <div className="fl-col-popover-footer">
                        <button
                          type="button"
                          className="fl-col-reset-btn"
                          onClick={() => saveLayout({ ...layout, widths: {} })}
                        >
                          Auto-fit widths
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Content Body */}
        <div className={`fl-table-frame${moreOnRight && !isOverview ? " fl-more-right" : ""}`}>
        <div
          ref={tableContainerRef}
          className="fl-table-container"
          tabIndex={isOverview ? undefined : 0}
          role="region"
          aria-label={currentViewLabel}
          onKeyDown={e => {
            if (e.target !== e.currentTarget || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
            e.preventDefault();
            e.currentTarget.scrollLeft += e.key === "ArrowRight" ? 80 : -80;
          }}
          onScroll={(e) => {
            const el = e.currentTarget;
            setTableScrollTop(el.scrollTop);
            measureOverflow(el);
            maybeAutoLoadMore(el);
          }}
        >
          {activeKind === "WorkloadsOverview" || activeKind === "ClusterOverview" ? (
            <div className="fl-overview-cards">
              {[
                ["Pod", "Pods"],
                ["Deployment", "Deployments"],
                ["DaemonSet", "Daemon Sets"],
                ["StatefulSet", "Stateful Sets"],
                ["ReplicaSet", "Replica Sets"],
                ["Job", "Jobs"],
                ["CronJob", "Cron Jobs"],
                ["Service", "Services"],
                ["ConfigMap", "Config Maps"],
                ["Secret", "Secrets"],
              ].map(([k, label]) => {
                const rawCnt = (snapshot.resources || []).filter((r) => r.kind === k).length;
                const count = snapshot.overview_counts?.[k] ?? rawCnt;
                return (
                  <div key={k} className="fl-overview-card" onClick={() => handleSelectKind(k)}>
                    <div className="fl-overview-card-title">{label}</div>
                    <div className="fl-overview-card-count">{count.toLocaleString()}</div>
                  </div>
                );
              })}
            </div>
          ) : activeKind === "ClusterCatalog" ? (
            <table className="fl-table" style={tableStyle}>
              <thead>
                <tr>{columnHeaders}</tr>
              </thead>
              <tbody>
                {catalogList
                  .filter(
                    (c) =>
                      !searchQuery.trim() ||
                      c.name.toLowerCase().includes(searchQuery.trim().toLowerCase()) ||
                      (c.distro || "").toLowerCase().includes(searchQuery.trim().toLowerCase()),
                  )
                  .slice()
                  .sort((a, b) => {
                    if (sortCol === "nodes") {
                      const av = a.nodes ?? -1;
                      const bv = b.nodes ?? -1;
                      return sortAsc ? av - bv : bv - av;
                    }
                    const valOf = (c: ClusterContextInfo): string => {
                      switch (sortCol) {
                        case "source":
                          return "local";
                        case "labels":
                          return c.source || "~/.kube/config";
                        case "distro":
                          return c.distro || "";
                        case "version":
                          return c.version || "";
                        case "status":
                          return c.name === snapshot.current_context ? "connected" : "disconnected";
                        default:
                          return c.name || "";
                      }
                    };
                    const av = valOf(a);
                    const bv = valOf(b);
                    return sortAsc
                      ? av.localeCompare(bv, undefined, { numeric: true })
                      : bv.localeCompare(av, undefined, { numeric: true });
                  })
                  .map((c) => {
                    const isCur = c.name === snapshot.current_context;
                    const isPinned = activeHotbarNames.includes(c.name);
                    return (
                      <tr
                        key={c.name}
                        className={`fl-catalog-row ${isCur ? "selected" : ""}`}
                        onClick={() => handleSwitchContext(c.name, "Pod")}
                      >
                        {visibleCols.map((col) => {
                          if (col.id === "name") {
                            return (
                              <td key={col.id} className="fl-pinned">
                                <div className="fl-catalog-name-cell">
                                  <span
                                    className="fl-cluster-badge"
                                    style={{
                                      width: 24,
                                      height: 24,
                                      fontSize: 9.5,
                                      background: avatarColor(c.name),
                                    }}
                                  >
                                    {shortBadge(c)}
                                  </span>
                                  <strong className="fl-catalog-name-text">{c.name}</strong>
                                  <button
                                    type="button"
                                    className={`fl-catalog-pin-btn ${isPinned ? "pinned" : ""}`}
                                    title={isPinned ? "Remove from Hotbar" : "Add to Hotbar"}
                                    aria-label={isPinned ? "Remove from Hotbar" : "Add to Hotbar"}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      toggleClusterOnHotbar(c.name);
                                    }}
                                  >
                                    <svg
                                      width="14"
                                      height="14"
                                      viewBox="0 0 24 24"
                                      fill="currentColor"
                                      style={{ transform: "rotate(45deg)" }}
                                      aria-hidden="true"
                                    >
                                      <path d="M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3z" />
                                    </svg>
                                  </button>
                                </div>
                              </td>
                            );
                          }
                          if (col.id === "source") return <td key={col.id}>local</td>;
                          if (col.id === "labels") {
                            return (
                              <td key={col.id}>
                                <span className="fl-chip">file={c.source || "~/.kube/config"}</span>
                              </td>
                            );
                          }
                          if (col.id === "distro") return <td key={col.id}>{c.distro || "-"}</td>;
                          if (col.id === "version") return <td key={col.id}>{c.version || "-"}</td>;
                          if (col.id === "nodes") return <td key={col.id}>{c.nodes ?? "-"}</td>;
                          if (col.id === "status") {
                            return (
                              <td key={col.id}>
                                <span className={`fl-status-text ${isCur ? "ok" : ""}`}>
                                  {isCur ? "connected" : "disconnected"}
                                </span>
                              </td>
                            );
                          }
                          return <td key={col.id} />;
                        })}
                      </tr>
                    );
                  })}
                {renderTableSentinelRow(
                  visibleCols.length,
                  "Clusters",
                  catalogList.length,
                  catalogList.filter((c) => {
                    const q = searchQuery.trim().toLowerCase();
                    if (!q) return true;
                    return (
                      c.name.toLowerCase().includes(q) ||
                      (c.cluster || "").toLowerCase().includes(q) ||
                      (c.server || "").toLowerCase().includes(q) ||
                      (c.distro || "").toLowerCase().includes(q)
                    );
                  }).length,
                  false,
                )}
              </tbody>
            </table>
          ) : activeKind === "Event" ? (
            <table className="fl-table" style={tableStyle}>
              <thead><tr>{columnHeaders}</tr></thead>
              <tbody>
                {filteredEvents.length === 0 ? (
                  hasSearchQuery && paginationStatus.hasMore ? (
                    renderTableSentinelRow(visibleCols.length, "Events", rawActiveCategoryCount, 0, true)
                  ) : (
                    <tr>
                      <td colSpan={visibleCols.length} style={{ textAlign: "center", padding: "32px 16px", color: "var(--fl-fg-muted)" }}>
                        {banner && !banner.isError ? banner.text : "No events found."}
                      </td>
                    </tr>
                  )
                ) : (
                  <>
                    {virtualWin.topPadPx > 0 && (
                      <tr aria-hidden="true" style={{ height: virtualWin.topPadPx, border: "none" }}>
                        <td colSpan={visibleCols.length} style={{ padding: 0, border: "none" }} />
                      </tr>
                    )}
                    {visibleEvents.map((ev, i) => {
                      const cells: Record<string, React.ReactNode> = {
                        object: `${ev.kind}: ${ev.object}`,
                        type: <span className={`fl-status-text ${ev.event_type === "Warning" ? "warn" : "ok"}`}>{ev.event_type}</span>,
                        message: ev.message, namespace: ev.namespace, count: ev.count, age: formatCompactAge(ev.last_seen),
                      };
                      return (
                        <tr key={`${ev.namespace}/${ev.object}/${ev.reason}/${virtualWin.start + i}`} style={{ height: VIRTUAL_ROW_HEIGHT }}>
                          {visibleCols.map(col => (
                            <td key={col.id} className={col === pinned ? "fl-pinned fl-link-teal" : undefined}
                              title={col.id === "message" ? ev.message : undefined}>
                              {cells[col.id]}
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                    {virtualWin.bottomPadPx > 0 && (
                      <tr aria-hidden="true" style={{ height: virtualWin.bottomPadPx, border: "none" }}>
                        <td colSpan={visibleCols.length} style={{ padding: 0, border: "none" }} />
                      </tr>
                    )}
                    {renderTableSentinelRow(visibleCols.length, "Events", rawActiveCategoryCount, filteredEvents.length, true)}
                  </>
                )}
              </tbody>
            </table>
          ) : activeKind === "Workspace" ? (
            <table className="fl-table" style={tableStyle}>
              <thead><tr>{columnHeaders}</tr></thead>
              <tbody>
                {filteredWorkspace.length === 0 ? (
                  <tr>
                    <td colSpan={visibleCols.length} style={{ textAlign: "center", padding: "32px 16px", color: "var(--fl-fg-muted)" }}>
                      No workspace manifests found.
                    </td>
                  </tr>
                ) : (
                  <>
                    {virtualWin.topPadPx > 0 && (
                      <tr aria-hidden="true" style={{ height: virtualWin.topPadPx, border: "none" }}>
                        <td colSpan={visibleCols.length} style={{ padding: 0, border: "none" }} />
                      </tr>
                    )}
                    {visibleWorkspace.map((w, i) => (
                      <tr
                        key={`${w.fullPath}:${w.line}:${virtualWin.start + i}`}
                        style={{ height: VIRTUAL_ROW_HEIGHT }}
                        onClick={() => sendToBackend({ op: "open-location", path: w.fullPath, line: w.line })}
                      >
                        {visibleCols.map(col => <td key={col.id}
                          className={col === pinned ? "fl-pinned" : col.id === "path" ? "fl-link-teal" : undefined}>
                          {col.id === "path" ? <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                            <WorkspaceFileIcon icon={w.icon} />
                            <span>
                              {w.path}:{w.line + 1}
                            </span>
                          </span> : col.id === "kind" ? w.kind : col.id === "namespace" ? w.namespace : w.name}
                        </td>)}
                      </tr>
                    ))}
                    {virtualWin.bottomPadPx > 0 && (
                      <tr aria-hidden="true" style={{ height: virtualWin.bottomPadPx, border: "none" }}>
                        <td colSpan={visibleCols.length} style={{ padding: 0, border: "none" }} />
                      </tr>
                    )}
                    {renderTableSentinelRow(visibleCols.length, "Manifests", workspace.length, filteredWorkspace.length, false)}
                  </>
                )}
              </tbody>
            </table>
          ) : (
            <table className="fl-table" style={tableStyle}>
              <thead>
                <tr>
                  {activeKind !== "Node" && (
                    <th className="fl-icon-col" style={{ width: checkboxWidth, textAlign: "center" }}>
                      <input
                        type="checkbox"
                        className="fl-row-checkbox"
                        checked={
                          filteredResources.length > 0 &&
                          selectedCheckedResources.length === filteredResources.length
                        }
                        ref={(el) => {
                          if (el) {
                            el.indeterminate =
                              selectedCheckedResources.length > 0 &&
                              selectedCheckedResources.length < filteredResources.length;
                          }
                        }}
                        onChange={(e) => {
                          const next: Record<string, boolean> = {};
                          if (e.target.checked) {
                            for (const r of filteredResources) next[`${r.kind}:${r.namespace}/${r.name}`] = true;
                          }
                          setCheckedRows(next);
                        }}
                      />
                    </th>
                  )}
                  {columnHeaders}
                  <th style={tableOverflows ? { width: actionsWidth } : undefined} aria-label="Resource actions" />
                </tr>
              </thead>
              <tbody>
                {filteredResources.length === 0 ? (
                  hasSearchQuery && paginationStatus.hasMore ? (
                    renderTableSentinelRow(
                      visibleCols.length + (activeKind === "Node" ? 1 : 2),
                      currentViewLabel,
                      rawActiveCategoryCount,
                      0,
                      true,
                    )
                  ) : (
                    <tr>
                      <td
                        colSpan={visibleCols.length + (activeKind === "Node" ? 1 : 2)}
                        style={{ textAlign: "center", padding: "32px 16px", color: "var(--fl-fg-muted)" }}
                      >
                        {banner && !banner.isError
                          ? banner.text
                          : `No ${currentViewLabel} found in ${
                              snapshot.all_namespaces
                                ? "any namespace"
                                : selectedNamespaces.length > 1
                                  ? `namespaces "${selectedNamespaces.join('", "')}"`
                                  : `namespace "${selectedNamespaces[0] || snapshot.current_namespace}"`
                            }.`}
                      </td>
                    </tr>
                  )
                ) : (
                  <>
                    {virtualWin.topPadPx > 0 && (
                      <tr aria-hidden="true" style={{ height: virtualWin.topPadPx, border: "none" }}>
                        <td
                          colSpan={visibleCols.length + (activeKind === "Node" ? 1 : 2)}
                          style={{ padding: 0, border: "none" }}
                        />
                      </tr>
                    )}
                    {visibleResources.map((res) => {
                    const rowKey = `${res.kind}:${res.namespace}/${res.name}`;
                    const isSel = rowKey === selectedRowKey && drawerOpen;
                    return (
                      <tr
                        key={rowKey}
                        style={{ height: VIRTUAL_ROW_HEIGHT }}
                        className={isSel ? "selected" : ""}
                        onClick={(e) => {
                          e.stopPropagation();
                          setColMenuOpen(false);
                          setClusterMenuOpen(false);
                          setNsMenuOpen(false);
                          setHotbarContextMenu(null);
                          setRowActionMenu(null);
                          if (isSel) {
                            setDrawerOpen(false);
                          } else {
                            openResourceDrawer(res, "overview");
                          }
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          const estHeight = res.kind === "Pod" ? 215 : 150;
                          const openUpward = e.clientY + estHeight > window.innerHeight - 16;
                          setRowActionMenu({
                            res,
                            x: Math.max(12, Math.min(window.innerWidth - 188, e.clientX)),
                            y: e.clientY,
                            openUpward,
                            submenu: null,
                          });
                        }}
                      >
                        {activeKind !== "Node" && (
                          <td className="fl-icon-col" style={{ textAlign: "center" }} onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              className="fl-row-checkbox"
                              checked={Boolean(checkedRows[rowKey])}
                              onChange={(e) => setCheckedRows((prev) => ({ ...prev, [rowKey]: e.target.checked }))}
                            />
                          </td>
                        )}
                        {visibleCols.map((col) => (
                          <td
                            key={col.id}
                            className={col === pinned ? "fl-pinned" : col.id === "warning" ? "fl-icon-col" : undefined}
                            style={{ textAlign: col.align || "left" }}
                          >
                            {renderPodCell(res, col.id)}
                          </td>
                        ))}
                        <td
                          style={{ textAlign: "right", paddingRight: 10, whiteSpace: "nowrap" }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="fl-row-icon-btn"
                            title="Resource Actions"
                            aria-label="Resource Actions"
                            onClick={(e) => {
                              e.stopPropagation();
                              setColMenuOpen(false);
                              const r = e.currentTarget.getBoundingClientRect();
                              const estHeight = res.kind === "Pod" ? 215 : 150;
                              const openUpward = r.bottom + estHeight > window.innerHeight - 16;
                              setRowActionMenu((prev) =>
                                prev &&
                                prev.res.kind === res.kind &&
                                prev.res.namespace === res.namespace &&
                                prev.res.name === res.name
                                  ? null
                                  : {
                                      res,
                                      x: Math.max(12, Math.min(window.innerWidth - 188, r.right - 176)),
                                      y: openUpward ? r.top - 6 : r.bottom + 4,
                                      openUpward,
                                      submenu: null,
                                    },
                              );
                            }}
                          >
                            ⋮
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                    {virtualWin.bottomPadPx > 0 && (
                      <tr aria-hidden="true" style={{ height: virtualWin.bottomPadPx, border: "none" }}>
                        <td
                          colSpan={visibleCols.length + (activeKind === "Node" ? 1 : 2)}
                          style={{ padding: 0, border: "none" }}
                        />
                      </tr>
                    )}
                    {renderTableSentinelRow(
                      visibleCols.length + (activeKind === "Node" ? 1 : 2),
                      currentViewLabel,
                      rawActiveCategoryCount,
                      filteredResources.length,
                      activeKind !== "HelmRelease" && activeKind !== "CustomResourceDefinition",
                    )}
                  </>
                )}
              </tbody>
            </table>
          )}
        </div>
        </div>
        {/* Floating Scroll-to-Top pill after scrolling deep into virtualized lists */}
        {tableScrollTop > 600 &&
          activeKind !== "ClusterOverview" &&
          activeKind !== "WorkloadsOverview" && (
            <button
              type="button"
              className="fl-scroll-top-fab"
              style={{
                right:
                  (drawerOpen && selectedResource ? drawerWidth + 28 : 28) +
                  (selectedCheckedResources.length > 0 ? 54 : 0),
              }}
              title="Scroll back to top"
              onClick={(e) => {
                e.stopPropagation();
                resetScrollToTop();
              }}
            >
              ↑ Top
            </button>
          )}

        {/* Floating Bulk Remove Button ("Remove selected items (N)") */}
        {selectedCheckedResources.length > 0 &&
          activeKind !== "Node" &&
          activeKind !== "ClusterCatalog" &&
          activeKind !== "Event" &&
          activeKind !== "Workspace" &&
          activeKind !== "ClusterOverview" &&
          activeKind !== "WorkloadsOverview" && (
            <div
              className="fl-bulk-remove-wrap"
              style={{ right: drawerOpen && selectedResource ? drawerWidth + 28 : 28 }}
            >
              <div className="fl-bulk-remove-tooltip">
                Remove selected items ({selectedCheckedResources.length})
              </div>
              <button
                type="button"
                className="fl-bulk-remove-fab"
                title={`Remove selected items (${selectedCheckedResources.length})`}
                aria-label={`Remove selected items (${selectedCheckedResources.length})`}
                onClick={(e) => {
                  e.stopPropagation();
                  setBulkDeleteConfirmOpen(true);
                }}
              >
                <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
                  <line x1="4" y1="9" x2="14" y2="9" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          )}

        {/* Bulk Remove Confirmation Modal */}
        {bulkDeleteConfirmOpen && selectedCheckedResources.length > 0 && (
          <div
            className="fl-pf-modal-backdrop"
            onClick={(e) => {
              e.stopPropagation();
              setBulkDeleteConfirmOpen(false);
            }}
          >
            <div
              className="fl-pf-modal"
              style={{ width: 460 }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="fl-pf-modal-header">
                <span>Remove Selected Items </span>
                <span className="fl-pf-modal-target">({selectedCheckedResources.length})</span>
              </div>
              <div className="fl-pf-modal-body" style={{ gap: 12 }}>
                <div style={{ fontSize: 13, color: "var(--fl-fg)", lineHeight: 1.5 }}>
                  Are you sure you want to remove the following{" "}
                  <strong>{selectedCheckedResources.length}</strong> item(s)?
                </div>
                <div className="fl-bulk-remove-list">
                  {selectedCheckedResources.map((r) => (
                    <div key={`${r.kind}:${r.namespace}/${r.name}`} className="fl-bulk-remove-item">
                      <span className="fl-bulk-remove-item-name">{r.name}</span>
                      {r.namespace && <span className="fl-bulk-remove-item-ns">{r.namespace}</span>}
                    </div>
                  ))}
                </div>
                {activeKind !== "HelmRelease" && (
                  <label className="fl-pf-checkbox-row" style={{ marginTop: 2 }}>
                    <input
                      type="checkbox"
                      checked={bulkDeleteForce}
                      onChange={(e) => setBulkDeleteForce(e.target.checked)}
                    />
                    <span>Force delete (--force --grace-period=0)</span>
                  </label>
                )}
              </div>
              <div className="fl-pf-modal-footer">
                <button
                  type="button"
                  className="fl-pf-cancel-btn"
                  onClick={() => {
                    setBulkDeleteConfirmOpen(false);
                    setBulkDeleteForce(false);
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="fl-bulk-remove-confirm-btn"
                  autoFocus
                  onClick={() => executeBulkDelete(bulkDeleteForce)}
                >
                  {bulkDeleteForce ? "Force Remove" : "Remove"}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Floating Row Three-Dots Action Menu (Freelens style: Shell >, Logs >, Edit, Delete, Force Delete) */}
        {rowActionMenu && (
          <div
            className={`fl-row-action-menu ${rowActionMenu.openUpward ? "upward" : ""}`}
            style={{
              left: rowActionMenu.x,
              top: rowActionMenu.openUpward ? undefined : rowActionMenu.y,
              bottom: rowActionMenu.openUpward ? window.innerHeight - rowActionMenu.y : undefined,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {rowActionMenu.res.kind === "Pod" && (
              <>
                <div
                  className="fl-row-action-item"
                  onMouseEnter={() => setRowActionMenu((m) => (m ? { ...m, submenu: "shell" } : null))}
                  onClick={() => {
                    const items = getPodContainerItems(rowActionMenu.res, null, false);
                    const target = rowActionMenu.res;
                    setRowActionMenu(null);
                    openPodShellInTerminalTab(target, items[0]?.name || "");
                  }}
                >
                  <svg className="fl-row-action-icon" width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                    <path
                      fillRule="evenodd"
                      clipRule="evenodd"
                      d="M2.5 4.5A2 2 0 0 1 4.5 2.5h11a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-11zm3.07 2.27a.85.85 0 0 1 1.2-.04l3.2 2.9a.85.85 0 0 1 0 1.26l-3.2 2.9a.85.85 0 1 1-1.14-1.26L8.14 10.26 5.63 7.97a.85.85 0 0 1-.06-1.2zm4.68 5.48a.85.85 0 0 0 0 1.7h4a.85.85 0 0 0 0-1.7h-4z"
                      fill="currentColor"
                    />
                  </svg>
                  <span className="fl-row-action-label">Shell</span>
                  <svg className="fl-row-action-chevron" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  {rowActionMenu.submenu === "shell" && (
                    <div className="fl-row-action-submenu" onClick={(e) => e.stopPropagation()}>
                      {getPodContainerItems(rowActionMenu.res, null, false).map((c) => (
                        <div
                          key={c.name}
                          className="fl-container-menu-item"
                          onClick={() => {
                            const target = rowActionMenu.res;
                            setRowActionMenu(null);
                            openPodShellInTerminalTab(target, c.name);
                          }}
                        >
                          <span className={`fl-csq ${c.cls}`} />
                          <span style={{ flex: 1 }}>{c.name}</span>
                          {c.tag && (
                            <span style={{ fontSize: 10.5, color: "var(--fl-fg-muted)", marginLeft: 6 }}>
                              {c.tag}
                            </span>
                          )}
                        </div>
                      ))}
                      <div style={{ borderTop: "1px solid var(--fl-border)", margin: "4px 0" }} />
                      <div
                        className="fl-container-menu-item"
                        title="Attach an ephemeral busybox:latest debug container"
                        onClick={() => {
                          const target = rowActionMenu.res;
                          const items = getPodContainerItems(target, null, false);
                          setRowActionMenu(null);
                          openPodShellInTerminalTab(target, items[0]?.name || "", "busybox:latest");
                        }}
                      >
                        <span style={{ fontSize: 12, color: "var(--fl-teal)", fontWeight: 700 }}>{">_"}</span>
                        <span>Debug Shell (busybox:latest)</span>
                      </div>
                      <div
                        className="fl-container-menu-item"
                        title={`Attach an ephemeral ${debuggerImage} debug container`}
                        onClick={() => {
                          const target = rowActionMenu.res;
                          const items = getPodContainerItems(target, null, false);
                          setRowActionMenu(null);
                          openPodShellInTerminalTab(target, items[0]?.name || "", "custom");
                        }}
                      >
                        <span style={{ fontSize: 12, color: "var(--fl-teal)", fontWeight: 700 }}>{">_"}</span>
                        <span>{`Debug Shell (${debuggerImage})`}</span>
                      </div>
                    </div>
                  )}
                </div>

                <div
                  className="fl-row-action-item"
                  onMouseEnter={() => setRowActionMenu((m) => (m ? { ...m, submenu: "logs" } : null))}
                  onClick={() => {
                    const target = rowActionMenu.res;
                    const items = getPodContainerItems(target, null, true);
                    setRowActionMenu(null);
                    openPodLogsInEditorTab(target, items[0]?.name || "");
                  }}
                >
                  <svg className="fl-row-action-icon" width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                    <rect x="2.5" y="4" width="15" height="2.2" rx="0.8" fill="currentColor" />
                    <rect x="2.5" y="7.8" width="15" height="2.2" rx="0.8" fill="currentColor" />
                    <rect x="2.5" y="11.6" width="15" height="2.2" rx="0.8" fill="currentColor" />
                    <rect x="2.5" y="15.4" width="10" height="2.2" rx="0.8" fill="currentColor" />
                  </svg>
                  <span className="fl-row-action-label">Logs</span>
                  <svg className="fl-row-action-chevron" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  {rowActionMenu.submenu === "logs" && (
                    <div className="fl-row-action-submenu" onClick={(e) => e.stopPropagation()}>
                      {getPodContainerItems(rowActionMenu.res, null, true).map((c) => (
                        <div
                          key={c.name}
                          className="fl-container-menu-item"
                          onClick={() => {
                            const target = rowActionMenu.res;
                            setRowActionMenu(null);
                            openPodLogsInEditorTab(target, c.name);
                          }}
                        >
                          <span className={`fl-csq ${c.cls}`} />
                          <span style={{ flex: 1 }}>{c.name}</span>
                          {c.tag && (
                            <span style={{ fontSize: 10.5, color: "var(--fl-fg-muted)", marginLeft: 6 }}>
                              {c.tag}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}

            {rowActionMenu.res.kind === "Node" && (
              <div
                className="fl-row-action-item"
                onMouseEnter={() => setRowActionMenu((m) => (m ? { ...m, submenu: "shell" } : null))}
                onClick={() => {
                  const target = rowActionMenu.res;
                  setRowActionMenu(null);
                  openNodeShellInTerminalTab(target, "host");
                }}
              >
                <svg className="fl-row-action-icon" width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path
                    fillRule="evenodd"
                    clipRule="evenodd"
                    d="M2.5 4.5A2 2 0 0 1 4.5 2.5h11a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-11zm3.07 2.27a.85.85 0 0 1 1.2-.04l3.2 2.9a.85.85 0 0 1 0 1.26l-3.2 2.9a.85.85 0 1 1-1.14-1.26L8.14 10.26 5.63 7.97a.85.85 0 0 1-.06-1.2zm4.68 5.48a.85.85 0 0 0 0 1.7h4a.85.85 0 0 0 0-1.7h-4z"
                    fill="currentColor"
                  />
                </svg>
                <span className="fl-row-action-label">Shell</span>
                <svg className="fl-row-action-chevron" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                {rowActionMenu.submenu === "shell" && (
                  <div className="fl-row-action-submenu" onClick={(e) => e.stopPropagation()}>
                    <div
                      className="fl-container-menu-item"
                      onClick={() => {
                        const target = rowActionMenu.res;
                        setRowActionMenu(null);
                        openNodeShellInTerminalTab(target, "host");
                      }}
                    >
                      <span style={{ fontSize: 12, color: "var(--fl-teal)", fontWeight: 700 }}>{">_"}</span>
                      <span>Node Host Shell (nsenter /host)</span>
                    </div>
                    <div style={{ borderTop: "1px solid var(--fl-border)", margin: "4px 0" }} />
                    <div
                      className="fl-container-menu-item"
                      onClick={() => {
                        const target = rowActionMenu.res;
                        setRowActionMenu(null);
                        openNodeShellInTerminalTab(target, "busybox");
                      }}
                    >
                      <span style={{ fontSize: 12, color: "var(--fl-teal)", fontWeight: 700 }}>{">_"}</span>
                      <span>Debug Shell (busybox:latest)</span>
                    </div>
                    <div
                      className="fl-container-menu-item"
                      onClick={() => {
                        const target = rowActionMenu.res;
                        setRowActionMenu(null);
                        openNodeShellInTerminalTab(target, "custom");
                      }}
                    >
                      <span style={{ fontSize: 12, color: "var(--fl-teal)", fontWeight: 700 }}>{">_"}</span>
                      <span>{`Debug Shell (${debuggerImage})`}</span>
                    </div>
                  </div>
                )}
              </div>
            )}

            {["Deployment", "StatefulSet", "DaemonSet"].includes(rowActionMenu.res.kind) && (
              <div
                className="fl-row-action-item"
                onMouseEnter={() => setRowActionMenu((m) => (m ? { ...m, submenu: null } : null))}
                onClick={() => {
                  const target = rowActionMenu.res;
                  setRowActionMenu(null);
                  sendToBackend({
                    op: "restart",
                    kind: target.kind,
                    namespace: target.namespace,
                    name: target.name,
                  });
                }}
              >
                <svg className="fl-row-action-icon" width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path
                    d="M15.5 10a5.5 5.5 0 1 1-1.6-3.9L15.5 7.7M15.5 4.2v3.5H12"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                <span className="fl-row-action-label">Restart</span>
              </div>
            )}

            <div
              className="fl-row-action-item"
              onMouseEnter={() => setRowActionMenu((m) => (m ? { ...m, submenu: null } : null))}
              onClick={() => {
                const target = rowActionMenu.res;
                setRowActionMenu(null);
                openResourceYamlInEditorTab(target);
              }}
            >
              <svg className="fl-row-action-icon" width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <path
                  d="M3 14.25V17h2.75L13.86 8.89l-2.75-2.75L3 14.25zM16.71 6.04a.75.75 0 0 0 0-1.06l-1.69-1.69a.75.75 0 0 0-1.06 0l-1.32 1.32 2.75 2.75 1.32-1.32z"
                  fill="currentColor"
                />
              </svg>
              <span className="fl-row-action-label">Edit</span>
            </div>

            {rowActionMenu.res.kind !== "Node" && (
              <div
                className="fl-row-action-item"
                onMouseEnter={() => setRowActionMenu((m) => (m ? { ...m, submenu: null } : null))}
                onClick={() => {
                  const target = rowActionMenu.res;
                  const removedKey = `${target.kind}:${target.namespace}/${target.name}`;
                  setRowActionMenu(null);
                  if (selectedRowKey === removedKey) {
                    setDrawerOpen(false);
                    setSelectedRowKey(null);
                  }
                  setSnapshot((prev) => ({
                    ...prev,
                    resources: (prev.resources || []).filter(
                      (r) => `${r.kind}:${r.namespace}/${r.name}` !== removedKey,
                    ),
                    helm_releases: (prev.helm_releases || []).filter(
                      (rel) => `HelmRelease:${rel.namespace || "default"}/${rel.name}` !== removedKey,
                    ),
                  }));
                  removeDeletedFromRemoteSearch(new Set([removedKey]));
                  sendToBackend({
                    op: "delete",
                    context: snapshot.current_context,
                    kind: target.kind,
                    namespace: target.namespace,
                    name: target.name,
                    force: false,
                  });
                }}
              >
                <svg className="fl-row-action-icon" width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path
                    d="M5.5 16.5c0 .83.67 1.5 1.5 1.5h6c.83 0 1.5-.67 1.5-1.5v-9h-9v9zM15.25 4.5h-2.62l-.75-.75h-3.76l-.75.75H4.75V6h10.5V4.5z"
                    fill="currentColor"
                  />
                </svg>
                <span className="fl-row-action-label">Delete</span>
              </div>
            )}

            {rowActionMenu.res.kind !== "Node" && rowActionMenu.res.kind !== "HelmRelease" && (
              <div
                className="fl-row-action-item"
                onMouseEnter={() => setRowActionMenu((m) => (m ? { ...m, submenu: null } : null))}
                onClick={() => {
                  const target = rowActionMenu.res;
                  const removedKey = `${target.kind}:${target.namespace}/${target.name}`;
                  setRowActionMenu(null);
                  if (selectedRowKey === removedKey) {
                    setDrawerOpen(false);
                    setSelectedRowKey(null);
                  }
                  setSnapshot((prev) => ({
                    ...prev,
                    resources: (prev.resources || []).filter(
                      (r) => `${r.kind}:${r.namespace}/${r.name}` !== removedKey,
                    ),
                  }));
                  removeDeletedFromRemoteSearch(new Set([removedKey]));
                  sendToBackend({
                    op: "delete",
                    context: snapshot.current_context,
                    kind: target.kind,
                    namespace: target.namespace,
                    name: target.name,
                    force: true,
                  });
                }}
              >
                <svg className="fl-row-action-icon" width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path
                    fillRule="evenodd"
                    clipRule="evenodd"
                    d="M15.25 4.5h-2.62l-.75-.75h-3.76l-.75.75H4.75V6h10.5V4.5zM5.5 7.5v9c0 .83.67 1.5 1.5 1.5h6c.83 0 1.5-.67 1.5-1.5v-9h-9zm2.56 2.94a.65.65 0 0 1 .92 0L10 11.48l1.02-1.04a.65.65 0 1 1 .92.92L10.92 12.4l1.02 1.04a.65.65 0 1 1-.92.92L10 13.32l-1.02 1.04a.65.65 0 0 1-.92-.92l1.02-1.04-1.02-1.04a.65.65 0 0 1 0-.92z"
                    fill="currentColor"
                  />
                </svg>
                <span className="fl-row-action-label">Force Delete</span>
              </div>
            )}
          </div>
        )}

        {/* Slide-Over Right Detail Drawer (Screenshot 2) */}
        {drawerOpen && selectedResource && (
          <div
            className="fl-drawer"
            style={{ width: drawerWidth }}
            onClick={(e) => {
              e.stopPropagation();
              setLogContainerMenuOpen(false);
              setShellContainerMenuOpen(false);
            }}
          >
            <div className="fl-drawer-resizer" onMouseDown={startDrawerResize} />
            <div className="fl-drawer-header">
              <div className="fl-drawer-identity">
                <div className="fl-drawer-title" title={selectedResource.name}>
                  {selectedResource.kind.startsWith("CR:")
                    ? selectedResource.controlled_by_kind || selectedResource.kind.slice(3)
                    : selectedResource.kind}
                  : {selectedResource.name}
                </div>
                <div className="fl-drawer-scope" title={drawerScope}>
                  {drawerScope}
                </div>
              </div>
              <div className="fl-drawer-actions">
                {selectedResource.kind !== "Node" && (
                  <button
                    className={`fl-drawer-act-btn ${drawerMode === "overview" ? "active" : ""}`}
                    title="Properties Overview"
                    onClick={() => openResourceDrawer(selectedResource, "overview")}
                  >
                    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                      <rect x="2" y="3.5" width="16" height="13" rx="2.5" fill="currentColor" />
                      <circle cx="9.2" cy="9.5" r="2.7" stroke="var(--fl-bg-elevated)" strokeWidth="1.8" />
                      <line
                        x1="11.3"
                        y1="11.6"
                        x2="13.8"
                        y2="14.1"
                        stroke="var(--fl-bg-elevated)"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                      />
                    </svg>
                  </button>
                )}
                {selectedResource.kind === "Node" && (
                  <>
                    <div className="fl-drawer-act-wrap" onClick={(e) => e.stopPropagation()}>
                      <button
                        className={`fl-drawer-act-btn ${shellContainerMenuOpen ? "active" : ""}`}
                        title="Open Node Shell in Terminal Tab"
                        onClick={() => {
                          setLogContainerMenuOpen(false);
                          setShellContainerMenuOpen((v) => !v);
                        }}
                      >
                        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                          <rect x="2.5" y="2.5" width="15" height="15" rx="2.5" fill="currentColor" />
                          <path
                            d="M6 7.4L9.2 10L6 12.6"
                            stroke="var(--fl-bg-elevated)"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                          <line
                            x1="10.2"
                            y1="12.8"
                            x2="14"
                            y2="12.8"
                            stroke="var(--fl-bg-elevated)"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                          />
                        </svg>
                      </button>
                      {shellContainerMenuOpen && (
                        <div className="fl-container-menu" style={{ minWidth: 250 }}>
                          <div
                            className="fl-container-menu-item"
                            title="Enter Node's native OS shell via nsenter / chroot /host"
                            onClick={() => {
                              setShellContainerMenuOpen(false);
                              openNodeShellInTerminalTab(selectedResource, "host");
                            }}
                          >
                            <span style={{ fontSize: 12, color: "var(--fl-teal)", fontWeight: 700 }}>{">_"}</span>
                            <span>Node Host Shell (nsenter /host)</span>
                          </div>
                          <div style={{ borderTop: "1px solid var(--fl-border)", margin: "4px 0" }} />
                          <div
                            className="fl-container-menu-item"
                            title="Open BusyBox debug shell with Node root filesystem mounted at /host"
                            onClick={() => {
                              setShellContainerMenuOpen(false);
                              openNodeShellInTerminalTab(selectedResource, "busybox");
                            }}
                          >
                            <span style={{ fontSize: 12, color: "var(--fl-teal)", fontWeight: 700 }}>{">_"}</span>
                            <span>Debug Shell (busybox:latest)</span>
                          </div>
                          <div
                            className="fl-container-menu-item"
                            title={`Open ${debuggerImage} debug shell with Node root filesystem mounted at /host`}
                            onClick={() => {
                              setShellContainerMenuOpen(false);
                              openNodeShellInTerminalTab(selectedResource, "custom");
                            }}
                          >
                            <span style={{ fontSize: 12, color: "var(--fl-teal)", fontWeight: 700 }}>{">_"}</span>
                            <span>{`Debug Shell (${debuggerImage})`}</span>
                          </div>
                        </div>
                      )}
                    </div>
                    {(() => {
                      const isCordoned =
                        selectedResource.status.includes("SchedulingDisabled") ||
                        Boolean(drawerJson?.spec?.unschedulable);
                      return (
                        <button
                          className="fl-drawer-act-btn"
                          title={isCordoned ? "Uncordon" : "Cordon"}
                          onClick={() => {
                            setBanner({
                              text: `${isCordoned ? "Uncordoning" : "Cordoning"} node ${selectedResource.name}…`,
                              isError: false,
                            });
                            sendToBackend({
                              op: "cordon-node",
                              name: selectedResource.name,
                              uncordon: isCordoned,
                            });
                          }}
                        >
                          {isCordoned ? (
                            <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                              <circle cx="10" cy="10" r="7.5" fill="currentColor" />
                              <path d="M8.2 6.8L13.5 10L8.2 13.2V6.8Z" fill="var(--fl-bg-elevated)" />
                            </svg>
                          ) : (
                            <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                              <circle cx="10" cy="10" r="7.5" fill="currentColor" />
                              <rect x="7.5" y="6.8" width="1.8" height="6.4" rx="0.5" fill="var(--fl-bg-elevated)" />
                              <rect x="10.7" y="6.8" width="1.8" height="6.4" rx="0.5" fill="var(--fl-bg-elevated)" />
                            </svg>
                          )}
                        </button>
                      );
                    })()}
                    <button
                      className="fl-drawer-act-btn"
                      title="Drain"
                      onClick={() => {
                        setBanner({
                          text: `Draining node ${selectedResource.name}…`,
                          isError: false,
                        });
                        sendToBackend({
                          op: "drain-node",
                          name: selectedResource.name,
                        });
                      }}
                    >
                      <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                        <path
                          d="M12.5 13h3.2v1.6h-3.2V13zm0-6.4h5v1.6h-5V6.6zm0 3.2h4.2v1.6h-4.2V9.8zM3.2 14.6c0 .88.72 1.6 1.6 1.6h4.8c.88 0 1.6-.72 1.6-1.6V6.6H3.2v8zm8.8-10.4H9.6l-.8-.8H5.6l-.8.8H2.4v1.6H12V4.2z"
                          fill="currentColor"
                        />
                      </svg>
                    </button>
                  </>
                )}
                {selectedResource.kind === "Pod" && (
                  <>
                    <div className="fl-drawer-act-wrap" onClick={(e) => e.stopPropagation()}>
                      <button
                        className={`fl-drawer-act-btn ${shellContainerMenuOpen ? "active" : ""}`}
                        title="Open Pod Shell in Terminal Tab"
                        onClick={() => {
                          setLogContainerMenuOpen(false);
                          setShellContainerMenuOpen((v) => !v);
                        }}
                      >
                        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                          <rect x="2.5" y="2.5" width="15" height="15" rx="2.5" fill="currentColor" />
                          <path
                            d="M6 7.4L9.2 10L6 12.6"
                            stroke="var(--fl-bg-elevated)"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                          <line
                            x1="10.2"
                            y1="12.8"
                            x2="14"
                            y2="12.8"
                            stroke="var(--fl-bg-elevated)"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                          />
                        </svg>
                      </button>
                      {shellContainerMenuOpen && (
                        <div className="fl-container-menu" style={{ minWidth: 250 }}>
                          {getPodContainerItems(selectedResource, drawerJson, false).map((c) => (
                            <div
                              key={c.name}
                              className="fl-container-menu-item"
                              title={`Open shell in container ${c.name} (kubectl exec -it)`}
                              onClick={() => {
                                setShellContainerMenuOpen(false);
                                setLogContainer(c.name);
                                openPodShellInTerminalTab(selectedResource, c.name);
                              }}
                            >
                              <span className={`fl-csq ${c.cls}`} />
                              <span style={{ flex: 1 }}>{c.name}</span>
                              {c.tag && (
                                <span style={{ fontSize: 10.5, color: "var(--fl-fg-muted)", marginLeft: 6 }}>
                                  {c.tag}
                                </span>
                              )}
                            </div>
                          ))}
                          <div style={{ borderTop: "1px solid var(--fl-border)", margin: "4px 0" }} />
                          <div
                            className="fl-container-menu-item"
                            title="Attach an ephemeral busybox:latest debug container (kubectl debug --image=busybox:latest)"
                            onClick={() => {
                              setShellContainerMenuOpen(false);
                              const items = getPodContainerItems(selectedResource, drawerJson);
                              const targetContainer = logContainer || items[0]?.name || "";
                              openPodShellInTerminalTab(selectedResource, targetContainer, "busybox:latest");
                            }}
                          >
                            <span style={{ fontSize: 12, color: "var(--fl-teal)", fontWeight: 700 }}>{">_"}</span>
                            <span>Debug Shell (busybox:latest)</span>
                          </div>
                          <div
                            className="fl-container-menu-item"
                            title={`Attach an ephemeral ${debuggerImage} debug container (kubectl debug --image=${debuggerImage})`}
                            onClick={() => {
                              setShellContainerMenuOpen(false);
                              const items = getPodContainerItems(selectedResource, drawerJson);
                              const targetContainer = logContainer || items[0]?.name || "";
                              openPodShellInTerminalTab(selectedResource, targetContainer, "custom");
                            }}
                          >
                            <span style={{ fontSize: 12, color: "var(--fl-teal)", fontWeight: 700 }}>{">_"}</span>
                            <span>{`Debug Shell (${debuggerImage})`}</span>
                          </div>
                        </div>
                      )}
                    </div>
                    <div className="fl-drawer-act-wrap" onClick={(e) => e.stopPropagation()}>
                      <button
                        className={`fl-drawer-act-btn ${logContainerMenuOpen ? "active" : ""}`}
                        aria-label="Pod Logs"
                        title="Pod Logs"
                        onClick={() => {
                          setShellContainerMenuOpen(false);
                          const items = getPodContainerItems(selectedResource, drawerJson, true);
                          if (items.length > 1) {
                            setLogContainerMenuOpen((v) => !v);
                          } else {
                            openPodLogsInEditorTab(selectedResource, items[0]?.name || "");
                          }
                        }}
                      >
                        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                          <rect x="2.5" y="4" width="15" height="2.2" rx="0.8" fill="currentColor" />
                          <rect x="2.5" y="7.8" width="15" height="2.2" rx="0.8" fill="currentColor" />
                          <rect x="2.5" y="11.6" width="15" height="2.2" rx="0.8" fill="currentColor" />
                          <rect x="2.5" y="15.4" width="10" height="2.2" rx="0.8" fill="currentColor" />
                        </svg>
                      </button>
                      {logContainerMenuOpen && (
                        <div className="fl-container-menu">
                          {getPodContainerItems(selectedResource, drawerJson, true).map((c) => (
                            <button
                              key={c.name}
                              type="button"
                              className="fl-container-menu-item"
                              onClick={() => {
                                setLogContainerMenuOpen(false);
                                openPodLogsInEditorTab(selectedResource, c.name);
                              }}
                            >
                              <span className={`fl-csq ${c.cls}`} />
                              <span style={{ flex: 1 }}>{c.name}</span>
                              {c.tag && (
                                <span style={{ fontSize: 10.5, color: "var(--fl-fg-muted)", marginLeft: 6 }}>
                                  {c.tag}
                                </span>
                              )}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </>
                )}
                {["Deployment", "StatefulSet", "DaemonSet"].includes(selectedResource.kind) && (
                  <button
                    className="fl-drawer-act-btn"
                    title="Rollout Restart Workload"
                    onClick={() =>
                      sendToBackend({
                        op: "restart",
                        kind: selectedResource.kind,
                        namespace: selectedResource.namespace,
                        name: selectedResource.name,
                      })
                    }
                  >
                    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                      <path
                        d="M15.5 10a5.5 5.5 0 1 1-1.6-3.9L15.5 7.7M15.5 4.2v3.5H12"
                        stroke="currentColor"
                        strokeWidth="1.9"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                )}
                {selectedResource.kind === "CronJob" && (
                  <>
                    <button
                      className="fl-drawer-act-btn"
                      title="Trigger CronJob Now"
                      onClick={() => {
                        setBanner({
                          text: `Triggering manual Job from CronJob/${selectedResource.name}…`,
                          isError: false,
                        });
                        sendToBackend({
                          op: "trigger-cronjob",
                          namespace: selectedResource.namespace,
                          name: selectedResource.name,
                        });
                      }}
                    >
                      <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                        <path d="M6.5 5.2L15 10L6.5 14.8V5.2Z" fill="currentColor" />
                      </svg>
                    </button>
                    {(() => {
                      const isSuspended = selectedResource.status === "Suspended" || Boolean(drawerJson?.spec?.suspend);
                      return (
                        <button
                          className="fl-drawer-act-btn"
                          title={isSuspended ? "Resume CronJob" : "Suspend CronJob"}
                          onClick={() => {
                            sendToBackend({
                              op: "suspend-cronjob",
                              namespace: selectedResource.namespace,
                              name: selectedResource.name,
                              suspend: !isSuspended,
                            });
                          }}
                        >
                          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                            <circle cx="10" cy="10" r="7.5" fill="currentColor" />
                            {isSuspended ? (
                              <path d="M8.2 6.8L13.5 10L8.2 13.2V6.8Z" fill="var(--fl-bg-elevated)" />
                            ) : (
                              <>
                                <rect x="7.5" y="6.8" width="1.8" height="6.4" rx="0.5" fill="var(--fl-bg-elevated)" />
                                <rect x="10.7" y="6.8" width="1.8" height="6.4" rx="0.5" fill="var(--fl-bg-elevated)" />
                              </>
                            )}
                          </svg>
                        </button>
                      );
                    })()}
                  </>
                )}
                <button
                  className="fl-drawer-act-btn"
                  title="Edit Live YAML in Editor Tab"
                  onClick={() => openResourceYamlInEditorTab(selectedResource)}
                >
                  <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                    <path
                      d="M3 14.25V17h2.75L13.86 8.89l-2.75-2.75L3 14.25zM16.71 6.04a.75.75 0 0 0 0-1.06l-1.69-1.69a.75.75 0 0 0-1.06 0l-1.32 1.32 2.75 2.75 1.32-1.32z"
                      fill="currentColor"
                    />
                  </svg>
                </button>
                <button
                  className="fl-drawer-act-btn"
                  title="Delete Resource"
                  onClick={() => {
                    const removedKey = `${selectedResource.kind}:${selectedResource.namespace}/${selectedResource.name}`;
                    setSnapshot((prev) => ({
                      ...prev,
                      resources: (prev.resources || []).filter(
                        (r) => `${r.kind}:${r.namespace}/${r.name}` !== removedKey,
                      ),
                    }));
                    removeDeletedFromRemoteSearch(new Set([removedKey]));
                    sendToBackend({
                      op: "delete",
                      context: snapshot.current_context,
                      kind: selectedResource.kind,
                      namespace: selectedResource.namespace,
                      name: selectedResource.name,
                      force: false,
                    });
                    setDrawerOpen(false);
                  }}
                >
                  <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                    <path
                      d="M5.5 16.5c0 .83.67 1.5 1.5 1.5h6c.83 0 1.5-.67 1.5-1.5v-9h-9v9zM15.25 4.5h-2.62l-.75-.75h-3.76l-.75.75H4.75V6h10.5V4.5z"
                      fill="currentColor"
                    />
                  </svg>
                </button>
                {selectedResource.kind !== "Node" && selectedResource.kind !== "HelmRelease" && (
                  <button
                    className="fl-drawer-act-btn"
                    title="Force Delete Resource (--force --grace-period=0)"
                    onClick={() => {
                      const removedKey = `${selectedResource.kind}:${selectedResource.namespace}/${selectedResource.name}`;
                      setSnapshot((prev) => ({
                        ...prev,
                        resources: (prev.resources || []).filter(
                          (r) => `${r.kind}:${r.namespace}/${r.name}` !== removedKey,
                        ),
                      }));
                      removeDeletedFromRemoteSearch(new Set([removedKey]));
                      sendToBackend({
                        op: "delete",
                        context: snapshot.current_context,
                        kind: selectedResource.kind,
                        namespace: selectedResource.namespace,
                        name: selectedResource.name,
                        force: true,
                      });
                      setDrawerOpen(false);
                    }}
                  >
                    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                      <path
                        fillRule="evenodd"
                        clipRule="evenodd"
                        d="M15.25 4.5h-2.62l-.75-.75h-3.76l-.75.75H4.75V6h10.5V4.5zM5.5 7.5v9c0 .83.67 1.5 1.5 1.5h6c.83 0 1.5-.67 1.5-1.5v-9h-9zm2.56 2.94a.65.65 0 0 1 .92 0L10 11.48l1.02-1.04a.65.65 0 1 1 .92.92L10.92 12.4l1.02 1.04a.65.65 0 1 1-.92.92L10 13.32l-1.02 1.04a.65.65 0 0 1-.92-.92l1.02-1.04-1.02-1.04a.65.65 0 0 1 0-.92z"
                        fill="currentColor"
                      />
                    </svg>
                  </button>
                )}
                <button className="fl-drawer-act-btn" title="Close" onClick={() => setDrawerOpen(false)}>
                  <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                    <path d="M5 5l10 10M15 5L5 15" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
                  </svg>
                </button>
              </div>
            </div>

            {drawerMode === "shell" ? (
              <div className="fl-pod-shell">
                {(selectedResource.containers?.length ?? 0) > 1 && (
                  <div className="fl-shell-toolbar">
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span style={{ color: "#8b949e" }}>Container:</span>
                      <select
                        className="fl-ns-select"
                        style={{
                          minWidth: 120,
                          height: 26,
                          background: "#21262d",
                          color: "#e6edf3",
                          borderColor: "#30363d",
                        }}
                        value={logContainer || selectedResource.containers?.[0] || ""}
                        onChange={(e) => setLogContainer(e.target.value)}
                      >
                        {(selectedResource.containers || []).map((c: string) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
                <PodTerminal
                  kind={selectedResource.kind === "Node" ? "Node" : "Pod"}
                  context={snapshot.current_context}
                  namespace={selectedResource.namespace || snapshot.current_namespace || "default"}
                  pod={selectedResource.name}
                  container={
                    logContainer ||
                    selectedResource.containers?.[0] ||
                    drawerJson?.metadata?.annotations?.["kubectl.kubernetes.io/default-container"] ||
                    drawerJson?.spec?.containers?.[0]?.name ||
                    ""
                  }
                />
              </div>
            ) : drawerMode === "yaml" ? (
              <div className="fl-yaml-editor-wrap">
                <div className="fl-yaml-toolbar">
                  <span style={{ fontSize: 12, fontWeight: 600 }}>
                    Live YAML — {selectedResource.kind}/{selectedResource.name}
                  </span>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button className="fl-icon-btn" onClick={() => openResourceDrawer(selectedResource, "yaml")}>
                      Reload
                    </button>
                    <button
                      className="fl-icon-btn"
                      onClick={() => {
                        setDrawerMode("describe");
                        setDrawerRawText("Running kubectl diff -f -…");
                        sendToBackend({ op: "diff-yaml", yaml: yamlDraft });
                      }}
                    >
                      Diff
                    </button>
                    <button
                      className="fl-icon-btn"
                      style={{ background: "var(--fl-teal)", color: "#fff", borderColor: "var(--fl-teal)" }}
                      onClick={() => {
                        setBanner({ text: "Applying edited YAML to cluster…", isError: false });
                        sendToBackend({ op: "apply-yaml", yaml: yamlDraft });
                      }}
                    >
                      Save &amp; Apply
                    </button>
                  </div>
                </div>
                <textarea
                  className="fl-yaml-textarea"
                  value={yamlDraft}
                  onChange={(e) => setYamlDraft(e.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                />
              </div>
            ) : drawerMode === "logs" ? (
              <div className="fl-yaml-editor-wrap">
                <div className="fl-yaml-toolbar">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span>Container:</span>
                    <select
                      className="fl-ns-select"
                      style={{ minWidth: 120, height: 28 }}
                      value={logContainer}
                      onChange={(e) => {
                        setLogContainer(e.target.value);
                        sendToBackend({
                          op: "pod-logs",
                          namespace: selectedResource.namespace,
                          name: selectedResource.name,
                          container: e.target.value || null,
                          previous: logPrevious,
                        });
                      }}
                    >
                      {(selectedResource.containers || []).map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                    <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={logPrevious}
                        onChange={(e) => {
                          setLogPrevious(e.target.checked);
                          sendToBackend({
                            op: "pod-logs",
                            namespace: selectedResource.namespace,
                            name: selectedResource.name,
                            container: logContainer || null,
                            previous: e.target.checked,
                          });
                        }}
                      />
                      Previous
                    </label>
                  </div>
                  <button
                    className="fl-icon-btn"
                    title="Open live streaming Pod logs (kubectl logs -f) in a regular Editor tab"
                    onClick={() => {
                      const container = logContainer || selectedResource.containers?.[0] || "";
                      openPodLogsInEditorTab(selectedResource, container);
                    }}
                  >
                    Follow in Editor Tab
                  </button>
                </div>
                <DrawerLogViewer text={drawerRawText} />
              </div>
            ) : drawerMode === "describe" ? (
              <pre className="fl-pre-output" style={{ flex: 1, overflow: "auto" }}>
                {drawerRawText}
              </pre>
            ) : (
              /* Structured Freelens Properties Drawer */
              <div className="fl-drawer-body">
                {drawerSupportsMetrics && (
                  <ResourceMetricsCharts
                    kind={selectedResource.kind}
                    drawerJson={drawerJson}
                    samples={drawerMetricsSamples}
                    loading={drawerMetricsLoading}
                    paused={metricsPaused}
                    timeWindow={metricsTimeWindow}
                    diskMode={metricsDiskMode}
                    selectedVolume={selectedChartVolume}
                    ioMode={metricsIoMode}
                    memoryScale={metricsMemoryScale}
                    limits={drawerResourceLimits}
                    onTimeWindowChange={setMetricsTimeWindow}
                    onDiskModeChange={(next) => {
                      setMetricsDiskMode(next);
                      drawerMetricsInFlightRef.current = 0;
                      setDrawerMetricsTick((n) => (n + 1) % 1_000_000);
                    }}
                    onSelectVolume={setSelectedChartVolume}
                    onIoModeChange={setMetricsIoMode}
                    onMemoryScaleChange={setMetricsMemoryScale}
                    onTogglePause={() => setMetricsPaused((p) => !p)}
                    onClear={() => {
                      if (drawerMetricsScopeKey) {
                        setResourceMetricsHistory((prev) =>
                          clearResourceMetricsScope(prev, drawerMetricsScopeKey),
                        );
                      }
                    }}
                  />
                )}

                <ResourceDetails
                  selectedResource={selectedResource}
                  drawerJson={drawerJson}
                  allResources={snapshot.resources || []}
                  allEvents={snapshot.events || []}
                  extraPods={drawerExtraPods}
                  extraResources={drawerExtraResources}
                  extraEvents={drawerExtraEvents}
                  parentResources={drawerExtraParents}
                  nodeDiskVolumes={drawerNodeDiskVolumes}
                  nodeDiskReason={drawerNodeDiskReason}
                  podVolumeUsages={latestDrawerMetricsSample?.volumes}
                  selectedChartVolume={selectedChartVolume}
                  onSelectChartVolume={(volId) => {
                    setMetricsDiskMode("fs");
                    setSelectedChartVolume(volId);
                  }}
                  formatCreatedDetailed={formatCreatedDetailed}
                  formatAgeShort={formatCompactAge}
                  statusClass={statusClass}
                  onSelectNamespace={handleSelectNamespace}
                  onSelectKind={handleSelectKind}
                  onOpenResourceByRef={openResourceByRef}
                  onPortForward={(kind, ns, name, port, openDialog) => {
                    if (openDialog) {
                      setPfModal({
                        kind,
                        namespace: ns,
                        name,
                        port,
                        address: "localhost",
                        localPort: "",
                        https: false,
                        openInBrowser: true,
                      });
                      return;
                    }
                    sendToBackend({
                      op: "port-forward",
                      context: snapshot.current_context,
                      kind,
                      namespace: ns,
                      name,
                      port,
                      localPort: "",
                      address: "localhost",
                      https: false,
                      openInBrowser: true,
                    });
                  }}
                />
              </div>
            )}
          </div>
        )}

        {pfModal && (
          <div
            className="fl-pf-modal-backdrop"
            onClick={(e) => {
              e.stopPropagation();
              setPfModal(null);
            }}
          >
            <div className="fl-pf-modal" onClick={(e) => e.stopPropagation()}>
              <div className="fl-pf-modal-header">
                <span>Port Forwarding for </span>
                <span className="fl-pf-modal-target">{pfModal.name}</span>
              </div>
              <div className="fl-pf-modal-body">
                <div className="fl-pf-row">
                  <label className="fl-pf-label">
                    <span>Addresses to listen on (comma separated):</span>
                    <span
                      className="fl-pf-info-icon"
                      title="Specify one or more local addresses (e.g. localhost, 127.0.0.1, 0.0.0.0)"
                    >
                      i
                    </span>
                  </label>
                  <input
                    type="text"
                    className="fl-pf-underline-input"
                    spellCheck={false}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    value={pfModal.address}
                    onChange={(e) => setPfModal({ ...pfModal, address: e.target.value })}
                  />
                </div>
                <div className="fl-pf-row">
                  <label className="fl-pf-label">Local port to forward from:</label>
                  <input
                    type="text"
                    className="fl-pf-underline-input"
                    placeholder="Random"
                    spellCheck={false}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    value={pfModal.localPort}
                    onChange={(e) => setPfModal({ ...pfModal, localPort: e.target.value.replace(/[^\d]/g, "") })}
                    autoFocus
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        sendToBackend({
                          op: "port-forward",
                          context: snapshot.current_context,
                          kind: pfModal.kind,
                          namespace: pfModal.namespace,
                          name: pfModal.name,
                          port: pfModal.port,
                          localPort: pfModal.localPort.trim(),
                          address: pfModal.address.trim() || "localhost",
                          https: pfModal.https,
                          openInBrowser: pfModal.openInBrowser,
                        });
                        setPfModal(null);
                      } else if (e.key === "Escape") {
                        setPfModal(null);
                      }
                    }}
                  />
                </div>
                <label className="fl-pf-checkbox-row">
                  <input
                    type="checkbox"
                    checked={pfModal.https}
                    onChange={(e) => setPfModal({ ...pfModal, https: e.target.checked })}
                  />
                  <span>https</span>
                </label>
                <label className="fl-pf-checkbox-row">
                  <input
                    type="checkbox"
                    checked={pfModal.openInBrowser}
                    onChange={(e) => setPfModal({ ...pfModal, openInBrowser: e.target.checked })}
                  />
                  <span>Open in Browser</span>
                </label>
              </div>
              <div className="fl-pf-modal-footer">
                <button type="button" className="fl-pf-cancel-btn" onClick={() => setPfModal(null)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="fl-pf-start-btn"
                  onClick={() => {
                    sendToBackend({
                      op: "port-forward",
                      context: snapshot.current_context,
                      kind: pfModal.kind,
                      namespace: pfModal.namespace,
                      name: pfModal.name,
                      port: pfModal.port,
                      localPort: pfModal.localPort.trim(),
                      address: pfModal.address.trim() || "localhost",
                      https: pfModal.https,
                      openInBrowser: pfModal.openInBrowser,
                    });
                    setPfModal(null);
                  }}
                >
                  Start
                </button>
              </div>
            </div>
          </div>
        )}

        {csqTooltip && (
          <div
            className="fl-csq-tooltip"
            style={{
              top: Math.min(window.innerHeight - 150, csqTooltip.y),
              left: Math.min(window.innerWidth - 360, Math.max(12, csqTooltip.x)),
            }}
          >
            <div className="fl-csq-tooltip-header">
              <strong>{csqTooltip.name}</strong>{" "}
              <span className={`fl-csq-tooltip-state ${csqTooltip.statusCls}`}>{csqTooltip.statusText}</span>
            </div>
            {csqTooltip.exitCode !== undefined && csqTooltip.exitCode !== null && (
              <div className="fl-csq-tooltip-row">
                <span className="fl-csq-tooltip-key">Exit Code</span>
                <span>{csqTooltip.exitCode}</span>
              </div>
            )}
            {csqTooltip.reason && (
              <div className="fl-csq-tooltip-row">
                <span className="fl-csq-tooltip-key">Reason</span>
                <span>{csqTooltip.reason}</span>
              </div>
            )}
            {csqTooltip.startedAt && (
              <div className="fl-csq-tooltip-row">
                <span className="fl-csq-tooltip-key">Started At</span>
                <span>{csqTooltip.startedAt}</span>
              </div>
            )}
            {csqTooltip.finishedAt && (
              <div className="fl-csq-tooltip-row">
                <span className="fl-csq-tooltip-key">Finished At</span>
                <span>{csqTooltip.finishedAt}</span>
              </div>
            )}
            {csqTooltip.containerId && (
              <div className="fl-csq-tooltip-row">
                <span className="fl-csq-tooltip-key">Container ID</span>
                <span>{csqTooltip.containerId}</span>
              </div>
            )}
          </div>
        )}
        </div>
      </div>
    </div>
  );
}
