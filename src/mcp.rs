//! OpenIDEA built-in MCP server tools for `dengliu.kubernetes` (`[[contributes.mcpTools]]`).
//!
//! Exposes semantic cluster/workspace inspection, structured Freelens Explorer UI navigation,
//! native CodeMirror log/YAML editor tab handoff, and confirmation-gated shell/mutation tools.

use crate::intelligence::{ProjectIndex, inspect_document, normalize_slashes};
use crate::kubectl::{
    ClusterSnapshot, FetchOptions, KubeConfigState, apply_or_diff_manifest, cordon_node,
    delete_cluster_resource_opts, event_matches_search_query, fetch_category_into_snapshot,
    fetch_category_with_options, inspect_cluster_resource, inspect_cluster_resource_json,
    open_debug_terminal, open_exec_or_debug_terminal, open_node_shell_terminal,
    open_port_forward_terminal, resolve_project, resource_matches_search_query, rollout_restart,
    run_kubectl, scale_workload, suspend_cronjob, trigger_cronjob, workspace_manifests_json,
};
use crate::manifest::parse_yaml;
use crate::{ContentTabTarget, KubernetesPlugin, VIEW_ID};
use openidea_plugin::details::ProcessLog;
use openidea_plugin::host::{self, storage};
use openidea_plugin::{
    ContentAction, ContentDiff, ContentTab, Error, Invocation, McpProvider, NotificationLevel,
    Severity,
};
use serde_json::{Value, json};

const MAX_MANIFEST_INSPECT_FILES: usize = 200;
const MAX_MANIFEST_ISSUES_PER_FILE: usize = 50;

fn parse_args(arguments: &str) -> Result<Value, Error> {
    if arguments.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(arguments).map_err(|e| Error::Invalid(format!("invalid JSON arguments: {e}")))
}

fn opt_nonempty_str<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn req_nonempty_str<'a>(v: &'a Value, key: &str) -> Result<&'a str, Error> {
    opt_nonempty_str(v, key).ok_or_else(|| Error::Invalid(format!("missing or empty `{key}`")))
}

fn cfg_with_overrides(args: &Value) -> KubeConfigState {
    let mut cfg = KubeConfigState::load();
    if let Some(ctx_name) = opt_nonempty_str(args, "context") {
        cfg.context = ctx_name.to_owned();
    }
    if args.get("allNamespaces").and_then(Value::as_bool) == Some(true) {
        cfg.all_namespaces = true;
    } else if let Some(ns) = opt_nonempty_str(args, "namespace") {
        cfg.all_namespaces = false;
        cfg.namespace = ns.to_owned();
        cfg.selected_namespaces = vec![ns.to_owned()];
    }
    cfg
}

fn severity_label(sev: Severity) -> &'static str {
    match sev {
        Severity::Error => "error",
        Severity::Warning => "warning",
        Severity::Info => "info",
        Severity::Hint => "hint",
    }
}

fn truncate_key(raw: String) -> String {
    if raw.len() <= 128 {
        return raw;
    }
    let mut end = 128;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    raw[..end].to_owned()
}

fn fetch_pod_logs_with_tail(
    project: &openidea_plugin::Project,
    cfg: &KubeConfigState,
    namespace: &str,
    pod: &str,
    container: Option<&str>,
    tail_lines: u32,
    previous: bool,
) -> Result<String, Error> {
    let mut args = cfg.target_args(Some(namespace));
    args.push("logs".into());
    args.push(pod.to_owned());
    if let Some(c) = container.filter(|c| !c.is_empty()) {
        args.extend(["-c".into(), c.to_owned()]);
    }
    if previous {
        args.push("--previous".into());
    }
    args.push(format!("--tail={tail_lines}"));
    let out = run_kubectl(project, &args, None)?;
    if out.status != Some(0) {
        return Err(Error::Failed(if out.stderr.trim().is_empty() {
            format!("kubectl logs failed for {namespace}/{pod}")
        } else {
            out.stderr.trim().to_owned()
        }));
    }
    Ok(out.stdout)
}

impl McpProvider for KubernetesPlugin {
    fn call(&mut self, tool: &str, arguments: &str, ctx: &Invocation) -> Result<String, Error> {
        let args = parse_args(arguments)?;
        match tool {
            "get_state" => self.mcp_get_state(&args, ctx),
            "list_resources" => self.mcp_list_resources(&args, ctx),
            "inspect_resource" => self.mcp_inspect_resource(&args, ctx),
            "inspect_manifests" => self.mcp_inspect_manifests(&args, ctx),
            "navigate" => self.mcp_navigate(&args, ctx),
            "open_pod_logs" => self.mcp_open_pod_logs(&args),
            "open_resource_yaml" => self.mcp_open_resource_yaml(&args, ctx),
            "open_shell" => self.mcp_open_shell(&args, ctx),
            "mutate_resource" => self.mcp_mutate_resource(&args, ctx),
            _ => Err(Error::NotFound(format!("unknown Kubernetes MCP tool `{tool}`"))),
        }
    }
}

impl KubernetesPlugin {
    fn mcp_get_state(&mut self, args: &Value, ctx: &Invocation) -> Result<String, Error> {
        let project = resolve_project(ctx).ok();
        let root = project
            .as_ref()
            .and_then(|p| p.root().ok())
            .unwrap_or_default();
        let mut cfg = KubeConfigState::load();
        let refresh_catalog = args
            .get("refreshCatalog")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if refresh_catalog && let Some(ref p) = project {
            self.ensure_catalog_loaded(p, &mut cfg);
        }
        let include_workspace = args
            .get("includeWorkspace")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let workspace = if include_workspace {
            self.index_mut(project.as_ref(), None)
                .ensure(project.as_ref(), None);
            let empty = ProjectIndex::default();
            let idx = self.index_for(project.as_ref(), None).unwrap_or(&empty);
            Some(workspace_manifests_json(idx, &root))
        } else {
            None
        };
        let snap = self.snapshot.as_ref();
        let current_context = if !cfg.context.is_empty() {
            cfg.context.clone()
        } else {
            snap.map(|s| s.current_context.clone()).unwrap_or_default()
        };
        let payload = json!({
            "context": current_context,
            "namespace": cfg.namespace,
            "allNamespaces": cfg.all_namespaces,
            "selectedNamespaces": cfg.active_namespaces(),
            "connected": snap.is_some_and(|s| s.connected),
            "contexts": snap.map(|s| s.contexts.clone()).unwrap_or_default(),
            "clusterCatalog": snap.map(|s| s.cluster_catalog.clone()).unwrap_or_default(),
            "namespaces": snap.map(|s| s.namespaces.clone()).unwrap_or_default(),
            "overviewCounts": snap.map(|s| s.overview_counts.clone()).unwrap_or_default(),
            "workspace": workspace,
        });
        Ok(payload.to_string())
    }

    fn mcp_list_resources(&mut self, args: &Value, ctx: &Invocation) -> Result<String, Error> {
        let project = resolve_project(ctx)?;
        let kind = req_nonempty_str(args, "kind")?;
        let cfg = cfg_with_overrides(args);
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .map(|n| (n as u32).clamp(1, 500))
            .unwrap_or(100);
        let search = opt_nonempty_str(args, "search").unwrap_or("");

        // Carry over cached CRD & cluster metadata so `CR:<crd>` kinds resolve cleanly.
        let mut working = ClusterSnapshot {
            current_context: cfg.context.clone(),
            current_namespace: cfg.namespace.clone(),
            all_namespaces: cfg.all_namespaces,
            selected_namespaces: cfg.active_namespaces(),
            contexts: self
                .snapshot
                .as_ref()
                .map(|s| s.contexts.clone())
                .unwrap_or_default(),
            cluster_catalog: self
                .snapshot
                .as_ref()
                .map(|s| s.cluster_catalog.clone())
                .unwrap_or_default(),
            resources: self
                .snapshot
                .as_ref()
                .map(|s| {
                    s.resources
                        .iter()
                        .filter(|r| r.kind == "CustomResourceDefinition")
                        .cloned()
                        .collect()
                })
                .unwrap_or_default(),
            ..ClusterSnapshot::default()
        };

        fetch_category_with_options(
            &project,
            &cfg,
            &mut working,
            kind,
            FetchOptions {
                limit,
                ..FetchOptions::default()
            },
        );

        let items: Value = if kind == "Event" {
            let list: Vec<_> = working
                .events
                .iter()
                .filter(|ev| search.is_empty() || event_matches_search_query(ev, search))
                .take(limit as usize)
                .collect();
            json!(list)
        } else if kind == "HelmRelease" {
            let search_lower = search.to_lowercase();
            let list: Vec<_> = working
                .helm_releases
                .iter()
                .filter(|rel| {
                    search_lower.is_empty()
                        || rel.name.to_lowercase().contains(&search_lower)
                        || rel.namespace.to_lowercase().contains(&search_lower)
                        || rel.chart.to_lowercase().contains(&search_lower)
                        || rel.status.to_lowercase().contains(&search_lower)
                })
                .take(limit as usize)
                .collect();
            json!(list)
        } else {
            let list: Vec<_> = working
                .resources
                .iter()
                .filter(|r| r.kind == kind)
                .filter(|r| search.is_empty() || resource_matches_search_query(r, search))
                .take(limit as usize)
                .collect();
            json!(list)
        };
        let count = items.as_array().map(Vec::len).unwrap_or(0);
        let page_info = working.page_info.get(kind).cloned();
        Ok(json!({
            "kind": kind,
            "context": working.current_context,
            "namespace": working.current_namespace,
            "allNamespaces": working.all_namespaces,
            "count": count,
            "items": items,
            "pageInfo": page_info,
            "error": working.error,
        })
        .to_string())
    }

    fn mcp_inspect_resource(&mut self, args: &Value, ctx: &Invocation) -> Result<String, Error> {
        let project = resolve_project(ctx)?;
        let kind = req_nonempty_str(args, "kind")?;
        let name = req_nonempty_str(args, "name")?;
        let cfg = cfg_with_overrides(args);
        let ns = opt_nonempty_str(args, "namespace").unwrap_or(cfg.namespace.as_str());
        let format = opt_nonempty_str(args, "format").unwrap_or("yaml");

        match format {
            "logs" => {
                if !kind.eq_ignore_ascii_case("Pod") {
                    return Err(Error::Invalid(
                        "`format: \"logs\"` is only supported for kind `Pod`".into(),
                    ));
                }
                let container = opt_nonempty_str(args, "container");
                let tail_lines = args
                    .get("tailLines")
                    .and_then(Value::as_u64)
                    .map(|n| (n as u32).clamp(1, 5_000))
                    .unwrap_or(cfg.tail_lines);
                let previous = args
                    .get("previous")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let logs = fetch_pod_logs_with_tail(
                    &project,
                    &cfg,
                    ns,
                    name,
                    container,
                    tail_lines,
                    previous,
                )?;
                Ok(json!({
                    "kind": "Pod",
                    "name": name,
                    "namespace": ns,
                    "context": cfg.context,
                    "container": container,
                    "tailLines": tail_lines,
                    "previous": previous,
                    "logs": logs,
                })
                .to_string())
            }
            "json" => {
                let raw = inspect_cluster_resource_json(&project, &cfg, kind, ns, name)?;
                let parsed: Value =
                    serde_json::from_str(&raw).unwrap_or_else(|_| Value::String(raw));
                Ok(json!({
                    "kind": kind,
                    "name": name,
                    "namespace": ns,
                    "context": cfg.context,
                    "format": "json",
                    "object": parsed,
                })
                .to_string())
            }
            "yaml" | "describe" => {
                let as_yaml = format == "yaml";
                let content = inspect_cluster_resource(&project, &cfg, kind, ns, name, as_yaml)?;
                Ok(json!({
                    "kind": kind,
                    "name": name,
                    "namespace": ns,
                    "context": cfg.context,
                    "format": format,
                    "content": content,
                })
                .to_string())
            }
            other => Err(Error::Invalid(format!("unsupported format `{other}`"))),
        }
    }

    fn mcp_inspect_manifests(&mut self, args: &Value, ctx: &Invocation) -> Result<String, Error> {
        let project = resolve_project(ctx)?;
        let mode = opt_nonempty_str(args, "mode").unwrap_or("inspect");
        let path = opt_nonempty_str(args, "path");
        let cfg = cfg_with_overrides(args);

        match mode {
            "inspect" => {
                let warn_latest = host::setting_bool("warnLatestTag").unwrap_or(true);
                let warn_resources = host::setting_bool("warnMissingResources").unwrap_or(true);
                if let Some(rel_path) = path {
                    let text = project.read_file(rel_path)?;
                    let idx = self.index_mut(Some(&project), Some(rel_path));
                    idx.ensure(Some(&project), Some((rel_path, &text)));
                    let parsed = idx
                        .files
                        .get(&normalize_slashes(rel_path))
                        .cloned()
                        .unwrap_or_else(|| parse_yaml(&text));
                    let issues: Vec<Value> = inspect_document(
                        idx,
                        rel_path,
                        &text,
                        &parsed,
                        warn_latest,
                        warn_resources,
                    )
                    .into_iter()
                    .take(MAX_MANIFEST_ISSUES_PER_FILE)
                    .map(|issue| {
                        json!({
                            "code": issue.diagnostic.code,
                            "severity": severity_label(issue.diagnostic.severity),
                            "line": issue.diagnostic.range.start.line + 1,
                            "column": issue.diagnostic.range.start.character + 1,
                            "message": issue.diagnostic.message,
                        })
                    })
                    .collect();
                    Ok(json!({
                        "mode": "inspect",
                        "path": rel_path,
                        "issueCount": issues.len(),
                        "issues": issues,
                    })
                    .to_string())
                } else {
                    self.index_mut(Some(&project), None)
                        .ensure(Some(&project), None);
                    let root = project.root().unwrap_or_default();
                    let root_norm = normalize_slashes(&root).trim_end_matches('/').to_owned();
                    let empty = ProjectIndex::default();
                    let idx = self.index_for(Some(&project), None).unwrap_or(&empty);
                    let mut files = Vec::new();
                    let mut total_issues = 0usize;
                    for (file_path, parsed) in idx.files.iter().take(MAX_MANIFEST_INSPECT_FILES) {
                        let rel = file_path
                            .strip_prefix(&root_norm)
                            .map(|s| s.trim_start_matches('/'))
                            .unwrap_or(file_path.as_str());
                        let Ok(text) = project.read_file(rel) else {
                            continue;
                        };
                        let found = inspect_document(
                            idx,
                            file_path,
                            &text,
                            parsed,
                            warn_latest,
                            warn_resources,
                        );
                        if found.is_empty() {
                            continue;
                        }
                        total_issues += found.len();
                        let issues: Vec<Value> = found
                            .into_iter()
                            .take(MAX_MANIFEST_ISSUES_PER_FILE)
                            .map(|issue| {
                                json!({
                                    "code": issue.diagnostic.code,
                                    "severity": severity_label(issue.diagnostic.severity),
                                    "line": issue.diagnostic.range.start.line + 1,
                                    "column": issue.diagnostic.range.start.character + 1,
                                    "message": issue.diagnostic.message,
                                })
                            })
                            .collect();
                        files.push(json!({ "path": rel, "issues": issues }));
                    }
                    Ok(json!({
                        "mode": "inspect",
                        "filesScanned": idx.files.len().min(MAX_MANIFEST_INSPECT_FILES),
                        "totalIssues": total_issues,
                        "files": files,
                    })
                    .to_string())
                }
            }
            "dry-run" | "diff" => {
                let rel_path = path.ok_or_else(|| {
                    Error::Invalid(format!("`path` is required when mode is `{mode}`"))
                })?;
                let text = project.read_file(rel_path)?;
                let output = apply_or_diff_manifest(&project, &cfg, &text, mode)?;
                let open_diff =
                    mode == "diff" && args.get("openDiff").and_then(Value::as_bool) == Some(true);
                let mut opened_diff = false;
                if open_diff {
                    let parsed = parse_yaml(&text);
                    let live = parsed.docs.first().and_then(|doc| {
                        let kind = doc.kind.as_ref()?.value.as_str();
                        let name = doc.name.as_ref()?.value.as_str();
                        let ns = doc
                            .namespace
                            .as_ref()
                            .map(|n| n.value.as_str())
                            .unwrap_or(cfg.namespace.as_str());
                        inspect_cluster_resource(&project, &cfg, kind, ns, name, true).ok()
                    });
                    let ctx_label = if cfg.context.is_empty() {
                        "current"
                    } else {
                        cfg.context.as_str()
                    };
                    let diff = match live {
                        Some(live_yaml) => ContentDiff {
                            left: live_yaml,
                            right: text,
                            left_label: Some(format!("Cluster ({ctx_label})")),
                            right_label: Some(rel_path.to_owned()),
                            title: Some(format!("Kubernetes Diff: {rel_path}")),
                        },
                        None => ContentDiff {
                            left: String::new(),
                            right: output.clone(),
                            left_label: Some(format!("Cluster ({ctx_label})")),
                            right_label: Some(format!("kubectl diff ({rel_path})")),
                            title: Some(format!("Kubernetes Diff: {rel_path}")),
                        },
                    };
                    host::open_diff(&diff, Some(rel_path))?;
                    opened_diff = true;
                }
                Ok(json!({
                    "mode": mode,
                    "path": rel_path,
                    "context": cfg.context,
                    "output": output,
                    "openedDiff": opened_diff,
                })
                .to_string())
            }
            other => Err(Error::Invalid(format!("unsupported mode `{other}`"))),
        }
    }

    fn mcp_navigate(&mut self, args: &Value, _ctx: &Invocation) -> Result<String, Error> {
        let mut cfg = KubeConfigState::load();
        let mut context_changed = false;
        let mut scope_changed = false;

        if let Some(ctx_name) = opt_nonempty_str(args, "context") {
            if cfg.context != ctx_name {
                cfg.context = ctx_name.to_owned();
                let _ = storage::set("context", &cfg.context);
                context_changed = true;
            }
        }
        if let Some(all_ns) = args.get("allNamespaces").and_then(Value::as_bool) {
            if all_ns {
                cfg.all_namespaces = true;
                scope_changed = true;
            } else if args.get("namespace").is_none() && args.get("namespaces").is_none() {
                cfg.all_namespaces = false;
                scope_changed = true;
            }
        }
        if let Some(arr) = args.get("namespaces").and_then(Value::as_array) {
            let list: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
            cfg.set_namespaces(list);
            scope_changed = true;
        } else if let Some(ns) = opt_nonempty_str(args, "namespace") {
            cfg.set_namespaces([ns]);
            scope_changed = true;
        }

        if scope_changed {
            cfg.persist_scope();
        }
        if context_changed || scope_changed {
            self.update_status_bar(&cfg);
        }

        // Bring the Kubernetes tool window to the front (requires an open project window).
        host::reveal_view(VIEW_ID)?;

        let resource = args.get("resource").and_then(Value::as_object).map(|r| {
            json!({
                "kind": r.get("kind").and_then(Value::as_str).unwrap_or(""),
                "name": r.get("name").and_then(Value::as_str).unwrap_or(""),
                "namespace": r.get("namespace").and_then(Value::as_str).unwrap_or(""),
                "drawerMode": r.get("drawerMode").and_then(Value::as_str).unwrap_or("overview"),
            })
        });
        let category = opt_nonempty_str(args, "category").or_else(|| {
            resource
                .as_ref()
                .and_then(|r| r.get("kind").and_then(Value::as_str))
                .filter(|s| !s.is_empty())
        });
        let search = args.get("search").and_then(Value::as_str);

        self.next_nav_id = self.next_nav_id.saturating_add(1);
        let nav_id = self.next_nav_id;
        let nav_msg = json!({
            "op": "mcp-navigate",
            "navId": nav_id,
            "context": opt_nonempty_str(args, "context"),
            "allNamespaces": args.get("allNamespaces").and_then(Value::as_bool),
            "namespaces": if scope_changed && !cfg.all_namespaces {
                Some(cfg.active_namespaces())
            } else {
                None
            },
            "category": category,
            "search": search,
            "resource": resource,
        });

        self.pending_navigation = Some(nav_msg.clone());
        host::post_view_message(VIEW_ID, &nav_msg.to_string())?;

        Ok(json!({
            "navigated": true,
            "navId": nav_id,
            "view": VIEW_ID,
            "context": cfg.context,
            "allNamespaces": cfg.all_namespaces,
            "selectedNamespaces": cfg.active_namespaces(),
            "category": category,
            "search": search,
            "resource": resource,
        })
        .to_string())
    }

    fn mcp_open_pod_logs(&self, args: &Value) -> Result<String, Error> {
        let pod = req_nonempty_str(args, "pod")?;
        let cfg = cfg_with_overrides(args);
        let ns = opt_nonempty_str(args, "namespace")
            .unwrap_or(if cfg.namespace.is_empty() { "default" } else { cfg.namespace.as_str() });
        let container = opt_nonempty_str(args, "container");
        let tail_lines = args
            .get("tailLines")
            .and_then(Value::as_u64)
            .map(|n| (n as u32).clamp(1, 10_000))
            .unwrap_or(cfg.tail_lines);

        let mut log_args = cfg.target_args(Some(ns));
        log_args.extend([
            "logs".into(),
            "-f".into(),
            format!("--tail={tail_lines}"),
            pod.to_owned(),
        ]);
        if let Some(c) = container {
            log_args.extend(["-c".into(), c.to_owned()]);
        }

        let title = match container {
            Some(c) => format!("Logs: {pod} ({c})"),
            None => format!("Logs: {pod}"),
        };
        let key = truncate_key(format!(
            "k8s-logs:{}|{ns}|{pod}|{}",
            cfg.context,
            container.unwrap_or("")
        ));
        let arg_refs: Vec<&str> = log_args.iter().map(String::as_str).collect();
        let log = ProcessLog::new("kubectl", &arg_refs)
            .toggle("timestamps", "Timestamps", &["--timestamps=true"])
            .toggle("previous", "Previous", &["--previous"]);
        host::open_log_tab(&key, &title, &log)?;

        Ok(json!({
            "opened": true,
            "key": key,
            "title": title,
            "pod": pod,
            "namespace": ns,
            "container": container,
            "context": cfg.context,
            "tailLines": tail_lines,
        })
        .to_string())
    }

    fn mcp_open_resource_yaml(&mut self, args: &Value, ctx: &Invocation) -> Result<String, Error> {
        let project = resolve_project(ctx)?;
        let kind = req_nonempty_str(args, "kind")?;
        let name = req_nonempty_str(args, "name")?;
        let cfg = cfg_with_overrides(args);
        let ns = opt_nonempty_str(args, "namespace").unwrap_or(cfg.namespace.as_str());

        let yaml = inspect_cluster_resource(&project, &cfg, kind, ns, name, true)?;
        let display_kind = kind.strip_prefix("CR:").unwrap_or(kind);
        let title = format!("{display_kind}: {name}.yaml");
        let key = truncate_key(format!("k8s-yaml:{}|{ns}|{kind}|{name}", cfg.context));
        self.content_tabs.insert(
            key.clone(),
            ContentTabTarget {
                context: cfg.context.clone(),
                namespace: ns.to_owned(),
                kind: kind.to_owned(),
                name: name.to_owned(),
            },
        );
        host::open_content_tab(&ContentTab {
            key: key.clone(),
            title: title.clone(),
            file_name: Some(format!("{name}.yaml")),
            language: Some("yaml".into()),
            content: yaml,
            read_only: false,
            actions: vec![
                ContentAction {
                    id: "reload".into(),
                    label: "Reload".into(),
                    icon: Some("rerun".into()),
                    primary: false,
                    save: false,
                },
                ContentAction {
                    id: "diff".into(),
                    label: "Diff".into(),
                    icon: Some("diff".into()),
                    primary: false,
                    save: false,
                },
                ContentAction {
                    id: "save".into(),
                    label: "Save & Apply".into(),
                    icon: Some("green-checkmark".into()),
                    primary: true,
                    save: true,
                },
            ],
        })?;

        Ok(json!({
            "opened": true,
            "key": key,
            "title": title,
            "kind": kind,
            "name": name,
            "namespace": ns,
            "context": cfg.context,
        })
        .to_string())
    }

    fn mcp_open_shell(&mut self, args: &Value, ctx: &Invocation) -> Result<String, Error> {
        let target = req_nonempty_str(args, "target")?;
        let name = req_nonempty_str(args, "name")?;
        let cfg = cfg_with_overrides(args);
        let ns = opt_nonempty_str(args, "namespace")
            .unwrap_or(if cfg.namespace.is_empty() { "default" } else { cfg.namespace.as_str() });
        let project = resolve_project(ctx).ok();

        match target {
            "pod" => {
                let container = opt_nonempty_str(args, "container");
                let mode = opt_nonempty_str(args, "mode").unwrap_or("exec");
                let image = opt_nonempty_str(args, "image");
                match mode {
                    "exec" => {
                        open_exec_or_debug_terminal(project.as_ref(), &cfg, ns, name, container)?;
                    }
                    "debug-busybox" => {
                        open_debug_terminal(
                            project.as_ref(),
                            &cfg,
                            ns,
                            name,
                            container,
                            Some(image.unwrap_or("busybox:latest")),
                        )?;
                    }
                    "debug-custom" => {
                        open_debug_terminal(project.as_ref(), &cfg, ns, name, container, image)?;
                    }
                    other => {
                        return Err(Error::Invalid(format!(
                            "unsupported pod shell mode `{other}` (use exec, debug-busybox, or debug-custom)"
                        )));
                    }
                }
                Ok(json!({
                    "opened": true,
                    "target": "pod",
                    "name": name,
                    "namespace": ns,
                    "container": container,
                    "mode": mode,
                    "context": cfg.context,
                })
                .to_string())
            }
            "node" => {
                let mode = opt_nonempty_str(args, "mode").unwrap_or("host-nsenter");
                let node_mode = match mode {
                    "host-nsenter" => Some("host"),
                    "debug-busybox" => Some("busybox"),
                    "debug-custom" => Some("custom"),
                    other => {
                        return Err(Error::Invalid(format!(
                            "unsupported node shell mode `{other}` (use host-nsenter, debug-busybox, or debug-custom)"
                        )));
                    }
                };
                open_node_shell_terminal(project.as_ref(), &cfg, name, node_mode)?;
                Ok(json!({
                    "opened": true,
                    "target": "node",
                    "name": name,
                    "mode": mode,
                    "context": cfg.context,
                })
                .to_string())
            }
            "port-forward" => {
                let kind = opt_nonempty_str(args, "kind").unwrap_or("Pod");
                let port = req_nonempty_str(args, "port")?;
                let local_port = opt_nonempty_str(args, "localPort");
                let address = opt_nonempty_str(args, "address");
                open_port_forward_terminal(
                    &cfg,
                    kind,
                    ns,
                    name,
                    port,
                    local_port,
                    address,
                    false,
                    false,
                )?;
                Ok(json!({
                    "opened": true,
                    "target": "port-forward",
                    "kind": kind,
                    "name": name,
                    "namespace": ns,
                    "port": port,
                    "localPort": local_port,
                    "address": address,
                    "context": cfg.context,
                })
                .to_string())
            }
            other => Err(Error::Invalid(format!("unsupported shell target `{other}`"))),
        }
    }

    fn mcp_mutate_resource(&mut self, args: &Value, ctx: &Invocation) -> Result<String, Error> {
        let project = resolve_project(ctx)?;
        let action = req_nonempty_str(args, "action")?;
        let cfg = cfg_with_overrides(args);
        let ns = opt_nonempty_str(args, "namespace").unwrap_or(cfg.namespace.as_str());

        let (affected_kind, output) = match action {
            "scale" => {
                let kind = opt_nonempty_str(args, "kind").unwrap_or("Deployment");
                let name = req_nonempty_str(args, "name")?;
                let replicas = args
                    .get("replicas")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| Error::Invalid("`replicas` is required for `scale`".into()))?
                    as u32;
                let out = scale_workload(&project, &cfg, kind, ns, name, replicas)?;
                (Some(kind.to_owned()), out)
            }
            "rollout-restart" => {
                let kind = opt_nonempty_str(args, "kind").unwrap_or("Deployment");
                let name = req_nonempty_str(args, "name")?;
                let out = rollout_restart(&project, &cfg, kind, ns, name)?;
                (Some(kind.to_owned()), out)
            }
            "apply-manifest" => {
                let yaml = if let Some(rel_path) = opt_nonempty_str(args, "path") {
                    project.read_file(rel_path)?
                } else if let Some(inline) = opt_nonempty_str(args, "yaml") {
                    inline.to_owned()
                } else {
                    return Err(Error::Invalid(
                        "either `path` or `yaml` is required for `apply-manifest`".into(),
                    ));
                };
                let out = apply_or_diff_manifest(&project, &cfg, &yaml, "apply")?;
                (None, out)
            }
            "delete" => {
                let kind = req_nonempty_str(args, "kind")?;
                let name = req_nonempty_str(args, "name")?;
                let force = args.get("force").and_then(Value::as_bool).unwrap_or(false);
                let out = delete_cluster_resource_opts(&project, &cfg, kind, ns, name, force)?;
                (Some(kind.to_owned()), out)
            }
            "cordon" | "uncordon" => {
                let name = req_nonempty_str(args, "name")?;
                let out = cordon_node(&project, &cfg, name, action == "uncordon")?;
                (Some("Node".into()), out)
            }
            "trigger-cronjob" => {
                let name = req_nonempty_str(args, "name")?;
                let out = trigger_cronjob(&project, &cfg, ns, name)?;
                (Some("Job".into()), out)
            }
            "suspend-cronjob" | "resume-cronjob" => {
                let name = req_nonempty_str(args, "name")?;
                let out = suspend_cronjob(&project, &cfg, ns, name, action == "suspend-cronjob")?;
                (Some("CronJob".into()), out)
            }
            other => return Err(Error::Invalid(format!("unsupported mutation action `{other}`"))),
        };

        if let Some(ref mut snap) = self.snapshot
            && let Some(ref kind) = affected_kind
            && (cfg.context.is_empty() || cfg.context == snap.current_context)
        {
            fetch_category_into_snapshot(&project, &cfg, snap, kind);
            self.post_snapshot(false);
        }

        let summary = output.lines().next().unwrap_or("Completed");
        host::notify(
            NotificationLevel::Info,
            &format!("Kubernetes: {action}"),
            summary,
        );

        Ok(json!({
            "ok": true,
            "action": action,
            "context": cfg.context,
            "namespace": ns,
            "output": output,
        })
        .to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use openidea_plugin::mock::MockHost;
    use openidea_plugin::views::{ViewEvent, Views};
    use openidea_plugin::{ContentTabAction, Event, Plugin, ProcessOutput};

    fn setup_mock_host() -> MockHost {
        let host = MockHost::install().with_capabilities(&[
            "project.read",
            "editor.read",
            "editor.write",
            "events",
            "storage",
            "clipboard",
            "net:127.0.0.1",
            "process:kubectl",
        ]);
        host.add_file(
            "deploy.yaml",
            r#"apiVersion: apps/v1
kind: Deployment
metadata:
  name: web-api
  namespace: production
spec:
  replicas: 2
  selector:
    matchLabels:
      app: web-api
  template:
    metadata:
      labels:
        app: web-api
    spec:
      containers:
        - name: api
          image: nginx:latest
"#,
        );
        host.on_process("kubectl", |args, _stdin| {
            if args.iter().any(|a| a == "scale") {
                return Ok(ProcessOutput {
                    status: Some(0),
                    stdout: "deployment.apps/web-api scaled\n".into(),
                    stderr: String::new(),
                });
            }
            if args.iter().any(|a| a == "rollout") {
                return Ok(ProcessOutput {
                    status: Some(0),
                    stdout: "deployment.apps/web-api restarted\n".into(),
                    stderr: String::new(),
                });
            }
            if args.iter().any(|a| a == "logs") {
                return Ok(ProcessOutput {
                    status: Some(0),
                    stdout: "2026-12-08T10:00:00Z started server\n".into(),
                    stderr: String::new(),
                });
            }
            if args.iter().any(|a| a == "diff") {
                return Ok(ProcessOutput {
                    status: Some(1),
                    stdout: "- replicas: 1\n+ replicas: 2\n".into(),
                    stderr: String::new(),
                });
            }
            if args.iter().any(|a| a == "apply") {
                return Ok(ProcessOutput {
                    status: Some(0),
                    stdout: "deployment.apps/web-api configured\n".into(),
                    stderr: String::new(),
                });
            }
            if args.iter().any(|a| a == "get") && args.iter().any(|a| a == "yaml") {
                return Ok(ProcessOutput {
                    status: Some(0),
                    stdout: "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web-api\n".into(),
                    stderr: String::new(),
                });
            }
            if args.iter().any(|a| a == "exec") {
                return Ok(ProcessOutput {
                    status: Some(0),
                    stdout: String::new(),
                    stderr: String::new(),
                });
            }
            Ok(ProcessOutput {
                status: Some(0),
                stdout: r#"{"kind":"List","items":[{"kind":"Pod","metadata":{"name":"web-api-1","namespace":"production"},"spec":{"nodeName":"node-1","containers":[{"name":"api"}]},"status":{"phase":"Running","podIP":"10.0.0.2","containerStatuses":[{"name":"api","ready":true,"restartCount":0}]}}]}"#.into(),
                stderr: String::new(),
            })
        });
        host
    }

    #[test]
    fn manifest_mcp_tool_schemas_are_valid_object_schemas_within_limits() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let manifest = std::fs::read_to_string(root.join("plugin.toml")).unwrap();
        let expected = [
            "get_state",
            "list_resources",
            "inspect_resource",
            "inspect_manifests",
            "navigate",
            "open_pod_logs",
            "open_resource_yaml",
            "open_shell",
            "mutate_resource",
        ];
        for name in expected {
            assert!(
                manifest.contains(&format!("name = \"{name}\"")),
                "missing tool `{name}` in plugin.toml"
            );
            assert!(
                name.len() <= 40
                    && name
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'),
                "invalid local tool name `{name}`"
            );
            let namespaced = format!("dengliu_kubernetes__{name}");
            assert!(namespaced.len() <= 64, "namespaced tool `{namespaced}` exceeds 64 bytes");
            let schema_path = root.join("schemas").join(format!("{name}.schema.json"));
            let raw = std::fs::read_to_string(&schema_path)
                .unwrap_or_else(|e| panic!("missing schema {}: {e}", schema_path.display()));
            let parsed: Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(parsed["type"], "object", "schema {name} must describe an object");
        }
    }

    #[test]
    fn navigate_reveals_view_updates_scope_and_flushes_on_init() {
        let host = setup_mock_host();
        let mut plugin = KubernetesPlugin::default();
        let ctx = host.invocation();

        let res = plugin
            .call(
                "navigate",
                &json!({
                    "context": "prod-east",
                    "namespace": "production",
                    "category": "Pod",
                    "search": "web-api",
                    "resource": {
                        "kind": "Pod",
                        "name": "web-api-1",
                        "namespace": "production",
                        "drawerMode": "overview"
                    }
                })
                .to_string(),
                &ctx,
            )
            .unwrap();
        let out: Value = serde_json::from_str(&res).unwrap();
        assert_eq!(out["navigated"], true);
        assert_eq!(out["navId"], 1);
        assert_eq!(out["context"], "prod-east");
        assert_eq!(host.revealed_views(), vec![VIEW_ID.to_owned()]);
        assert_eq!(storage::get("context").unwrap().as_deref(), Some("prod-east"));
        assert_eq!(storage::get("namespace").unwrap().as_deref(), Some("production"));
        assert!(plugin.pending_navigation.is_some());

        let msgs = host.view_messages();
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].0, VIEW_ID);
        let nav: Value = serde_json::from_str(&msgs[0].1).unwrap();
        assert_eq!(nav["op"], "mcp-navigate");
        assert_eq!(nav["navId"], 1);
        assert_eq!(nav["category"], "Pod");
        assert_eq!(nav["resource"]["name"], "web-api-1");

        // Cold-start init flushes pending_navigation so a freshly mounted WebView still navigates.
        plugin
            .handle(VIEW_ID, ViewEvent::Message(r#"{"op":"init","category":"Pod"}"#.into()), &ctx)
            .unwrap();
        assert!(plugin.pending_navigation.is_none());
        assert!(
            host.view_messages()
                .iter()
                .filter(|(v, m)| v == VIEW_ID && m.contains("\"mcp-navigate\""))
                .count()
                == 2
        );
    }

    #[test]
    fn open_pod_logs_and_open_resource_yaml_and_content_tab_actions_work() {
        let host = setup_mock_host();
        let mut plugin = KubernetesPlugin::default();
        let ctx = host.invocation();

        // Streaming native CodeMirror Pod Logs tab.
        let logs_res = plugin
            .call(
                "open_pod_logs",
                &json!({
                    "pod": "web-api-1",
                    "namespace": "production",
                    "container": "api",
                    "tailLines": 500
                })
                .to_string(),
                &ctx,
            )
            .unwrap();
        let logs_out: Value = serde_json::from_str(&logs_res).unwrap();
        assert_eq!(logs_out["opened"], true);
        let tabs = host.log_tabs();
        assert_eq!(tabs.len(), 1);
        assert_eq!(tabs[0].log.program, "kubectl");
        assert!(tabs[0].log.args.iter().any(|a| a == "-f"));
        assert!(tabs[0].log.args.iter().any(|a| a == "--tail=500"));
        assert!(tabs[0].log.args.iter().any(|a| a == "api"));
        assert_eq!(tabs[0].log.toggles.len(), 2);

        // Live YAML native CodeMirror content tab + Reload/Diff/Save event handling.
        let yaml_res = plugin
            .call(
                "open_resource_yaml",
                &json!({
                    "kind": "Deployment",
                    "name": "web-api",
                    "namespace": "production"
                })
                .to_string(),
                &ctx,
            )
            .unwrap();
        let yaml_out: Value = serde_json::from_str(&yaml_res).unwrap();
        assert_eq!(yaml_out["opened"], true);
        let tab_key = yaml_out["key"].as_str().unwrap().to_owned();
        assert!(plugin.content_tabs.contains_key(&tab_key));

        let reload_reply = plugin.run_content_tab_action(&ctx, &tab_key, "reload", "");
        assert_eq!(reload_reply.saved, Some(true));
        assert!(reload_reply.content.unwrap().contains("kind: Deployment"));

        let diff_reply = plugin.run_content_tab_action(&ctx, &tab_key, "diff", "edited: true\n");
        assert!(diff_reply.diff.is_some());

        let save_reply = plugin.run_content_tab_action(&ctx, &tab_key, "save", "apiVersion: apps/v1\n");
        assert_eq!(save_reply.saved, Some(true));

        // Verify handle_events routes Event::Other("content-tab-action") cleanly.
        let ev = Event::Other {
            kind: "content-tab-action".into(),
            data: serde_json::to_string(&ContentTabAction {
                request_id: "req-1".into(),
                key: tab_key,
                action: "reload".into(),
                content: String::new(),
            })
            .unwrap(),
        };
        plugin.handle_events(&[ev], &ctx);
    }

    #[test]
    fn get_state_inspect_manifests_open_shell_and_mutate_resource_behave_correctly() {
        let host = setup_mock_host();
        let mut plugin = KubernetesPlugin::default();
        let ctx = host.invocation();

        // get_state includes workspace manifests without blocking on cluster.
        let state_raw = plugin.call("get_state", "{}", &ctx).unwrap();
        let state: Value = serde_json::from_str(&state_raw).unwrap();
        assert_eq!(state["namespace"], "default");
        assert!(!state["workspace"].as_array().unwrap().is_empty());

        // inspect_manifests detects latest tag + missing resources on deploy.yaml.
        let insp_raw = plugin
            .call("inspect_manifests", &json!({ "path": "deploy.yaml" }).to_string(), &ctx)
            .unwrap();
        let insp: Value = serde_json::from_str(&insp_raw).unwrap();
        assert!(insp["issueCount"].as_u64().unwrap() >= 2, "{insp}");

        // inspect_manifests diff + openDiff opens OpenIDEA's native Diff Viewer.
        let diff_raw = plugin
            .call(
                "inspect_manifests",
                &json!({ "path": "deploy.yaml", "mode": "diff", "openDiff": true }).to_string(),
                &ctx,
            )
            .unwrap();
        let diff: Value = serde_json::from_str(&diff_raw).unwrap();
        assert_eq!(diff["openedDiff"], true);

        // inspect_resource logs format works for Pods and rejects non-Pods.
        let logs_raw = plugin
            .call(
                "inspect_resource",
                &json!({ "kind": "Pod", "name": "web-api-1", "namespace": "production", "format": "logs", "tailLines": 25 })
                    .to_string(),
                &ctx,
            )
            .unwrap();
        assert!(logs_raw.contains("started server"));
        assert!(
            plugin
                .call(
                    "inspect_resource",
                    &json!({ "kind": "Service", "name": "web-svc", "format": "logs" }).to_string(),
                    &ctx,
                )
                .is_err()
        );

        // open_shell launches native terminals for pod exec and port-forward.
        plugin
            .call(
                "open_shell",
                &json!({ "target": "pod", "name": "web-api-1", "namespace": "production", "mode": "exec" })
                    .to_string(),
                &ctx,
            )
            .unwrap();
        plugin
            .call(
                "open_shell",
                &json!({ "target": "port-forward", "kind": "Service", "name": "web-svc", "namespace": "production", "port": "8080:80" })
                    .to_string(),
                &ctx,
            )
            .unwrap();
        assert_eq!(host.terminals().len(), 2);

        // mutate_resource executes scale and rejects missing required args.
        let scaled_raw = plugin
            .call(
                "mutate_resource",
                &json!({ "action": "scale", "kind": "Deployment", "name": "web-api", "namespace": "production", "replicas": 4 })
                    .to_string(),
                &ctx,
            )
            .unwrap();
        assert!(scaled_raw.contains("scaled"));
        assert!(
            plugin
                .call("mutate_resource", &json!({ "action": "scale", "name": "web-api" }).to_string(), &ctx)
                .is_err()
        );
    }

    #[test]
    fn mutate_resource_delete_and_mutations_reject_flag_injection_before_launching_process() {
        use std::sync::{Arc, Mutex};

        type RecordedCall = (String, Vec<String>);
        let seen: Arc<Mutex<Vec<RecordedCall>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_kubectl = seen.clone();
        let seen_helm = seen.clone();

        let host = MockHost::install().with_capabilities(&[
            "project.read",
            "editor.read",
            "editor.write",
            "events",
            "storage",
            "clipboard",
            "net:127.0.0.1",
            "process:kubectl",
            "process:helm",
        ]);
        host.on_process("kubectl", move |args, _stdin| {
            seen_kubectl
                .lock()
                .unwrap()
                .push(("kubectl".into(), args.iter().map(|s| s.to_string()).collect()));
            Ok(ProcessOutput {
                status: Some(0),
                stdout: "pod \"web-api-0\" deleted\n".into(),
                stderr: String::new(),
            })
        });
        host.on_process("helm", move |args, _stdin| {
            seen_helm
                .lock()
                .unwrap()
                .push(("helm".into(), args.iter().map(|s| s.to_string()).collect()));
            Ok(ProcessOutput {
                status: Some(0),
                stdout: "release \"demo\" uninstalled\n".into(),
                stderr: String::new(),
            })
        });

        let mut plugin = KubernetesPlugin::default();
        let ctx = host.invocation();

        for bad in [
            json!({ "action": "delete", "kind": "Pod", "namespace": "fixture", "name": "--all" }),
            json!({ "action": "delete", "kind": "Pod", "namespace": "fixture", "name": "-lapp=web" }),
            json!({ "action": "delete", "kind": "--all-namespaces", "namespace": "fixture", "name": "web-api-0" }),
            json!({ "action": "delete", "kind": "CR:--all", "namespace": "fixture", "name": "web-api-0" }),
            json!({ "action": "delete", "kind": "Pod", "namespace": "--all-namespaces", "name": "web-api-0" }),
            json!({ "action": "delete", "kind": "HelmRelease", "namespace": "fixture", "name": "--no-hooks" }),
            json!({ "action": "delete", "kind": "HelmRelease", "namespace": "--all", "name": "demo" }),
            json!({ "action": "scale", "kind": "Deployment", "namespace": "fixture", "name": "--all", "replicas": 0 }),
            json!({ "action": "rollout-restart", "kind": "Deployment", "namespace": "fixture", "name": "--all" }),
            json!({ "action": "cordon", "name": "--selector=role=worker" }),
            json!({ "action": "trigger-cronjob", "namespace": "fixture", "name": "--dry-run=none" }),
            json!({ "action": "suspend-cronjob", "namespace": "fixture", "name": "--all" }),
        ] {
            let err = plugin
                .call("mutate_resource", &bad.to_string(), &ctx)
                .expect_err(&format!("expected rejection for {bad}"));
            assert!(
                matches!(err, Error::Invalid(_)),
                "expected Error::Invalid for {bad}, got {err:?}"
            );
        }

        assert!(
            seen.lock().unwrap().is_empty(),
            "flag-like inputs must record zero process invocations, got: {:?}",
            seen.lock().unwrap()
        );

        // Legitimate delete still succeeds and terminates kubectl options with `--` before positional args.
        let ok_raw = plugin
            .call(
                "mutate_resource",
                &json!({
                    "action": "delete",
                    "kind": "Pod",
                    "namespace": "fixture",
                    "name": "web-api-0",
                    "force": true
                })
                .to_string(),
                &ctx,
            )
            .unwrap();
        assert!(ok_raw.contains("deleted"));
        let calls = seen.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "kubectl");
        let dash_idx = calls[0]
            .1
            .iter()
            .position(|a| a == "--")
            .expect("expected `--` option terminator before positional delete arguments");
        assert_eq!(calls[0].1[dash_idx + 1], "pod");
        assert_eq!(calls[0].1[dash_idx + 2], "web-api-0");
    }
}
