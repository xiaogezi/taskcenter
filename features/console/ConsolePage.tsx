"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AiActivity } from "./AiActivity";

type Section = "sessions" | "settings" | "ai";
type Session = { sessionId: string; title?: string; status?: string };
type GateData = { selection?: { threadIds?: string[] } };
type HealthData = { ok?: boolean; control?: { uptimeSeconds?: number }; dashboard?: { readable?: boolean }; ledger?: { readable?: boolean; eventsReadable?: boolean }; watcher?: { healthy?: boolean } };
type Policy = { auto_accept_ready: boolean; auto_archive_missing_session: boolean; missing_session_archive_ms: number; auto_archive_stale_inactive: boolean; stale_inactive_archive_ms: number; ended_session_threshold_ms: number };
const actionHeaders = { "content-type": "application/json", "x-taskcenter-action": "delegate" };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/control${path}`, { cache: "no-store", ...init });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
  return data as T;
}

function usePending() {
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const run = useCallback(async (operation: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    try { await operation(); }
    finally { inFlight.current = false; setPending(false); }
  }, []);
  return [pending, run] as const;
}

function Layout({ section, children }: { section: Section; children: ReactNode }) {
  return <main className="task-workspace"><aside className="task-nav"><a className="task-logo" href="/tasks">TASK<span>CENTER</span></a><nav><a href="/tasks">任务工作区</a><a className={section === "ai" ? "active" : ""} href="/ai">后台日志</a><a className={section !== "ai" ? "active" : ""} href="/settings">设置</a></nav></aside><section className="task-main">{children}</section></main>;
}

export function ConsolePage({ section }: { section: Section }) {
  return <Layout section={section}>{section === "ai" ? <AiActivity request={api} /> : <Settings />}</Layout>;
}

function GateAllowlist() {
  const [busy, run] = usePending();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [ids, setIds] = useState<string[]>([]);
  const [notice, setNotice] = useState("");
  const load = useCallback(() => run(async () => {
    try {
      const [status, gate] = await Promise.all([api<{ sessions: Session[] }>("/session-status"), api<GateData>("/gate-session-allowlist")]);
      setSessions(status.sessions); setIds(gate.selection?.threadIds || []); setNotice("");
    } catch (error) { setNotice(error instanceof Error ? error.message : "读取失败"); }
  }), [run]);
  useEffect(() => { void load(); }, [load]);
  const toggle = (session_id: string, enabled: boolean) => run(async () => {
    if (enabled && !window.confirm("加入门禁豁免后，该会话可在没有活跃任务的情况下工作。确认加入？")) return;
    try {
      const gate = await api<GateData>("/gate-session-allowlist/session", { method: "POST", headers: actionHeaders, body: JSON.stringify({ session_id, enabled }) });
      setIds(gate.selection?.threadIds || []); setNotice(enabled ? "已加入门禁豁免" : "已退出门禁豁免");
    } catch (error) { setNotice(error instanceof Error ? error.message : "更新失败"); }
  });
  const allSessions: Session[] = [...sessions, ...ids.filter(id => !sessions.some(item => item.sessionId === id)).map(sessionId => ({ sessionId }))];
  return <div className="console-card"><p>豁免会话无需活跃任务即可工作；命令安全校验仍然生效。仅保存在本机。</p><button disabled={busy} onClick={load}>刷新白名单</button><p role="status">{busy ? "正在读取或更新…" : notice}</p>{allSessions.map(item => <label className="console-check console-path" key={item.sessionId}><input type="checkbox" disabled={busy} checked={ids.includes(item.sessionId)} onChange={event => void toggle(item.sessionId, event.target.checked)} />{item.title || item.sessionId}<small> {item.sessionId}</small></label>)}{!busy && !allSessions.length && <p>暂无可管理的会话。</p>}</div>;
}

function Settings() {
  const [busy, run] = usePending();
  const [health, setHealth] = useState<HealthData>();
  const [policy, setPolicy] = useState<Policy>();
  const [saved, setSaved] = useState<Policy>();
  const [notice, setNotice] = useState("");
  const [healthError, setHealthError] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const dirty = JSON.stringify(policy) !== JSON.stringify(saved);
  const loadHealth = useCallback(async () => {
    try { setHealth(await api<HealthData>("/health")); setHealthError(""); }
    catch (error) { setHealth(undefined); setHealthError(error instanceof Error ? error.message : "服务未连接"); }
  }, []);
  const load = useCallback(() => run(async () => {
    await loadHealth();
    try { const next = await api<Policy>("/acceptance-policy"); setPolicy(next); setSaved(next); setNotice(""); }
    catch (error) { setNotice(error instanceof Error ? error.message : "读取策略失败"); }
  }), [run, loadHealth]);
  useEffect(() => { const initial = window.setTimeout(() => { void load(); setAdvanced(window.location.pathname === "/sessions" || window.location.hash === "#session-settings" || new URLSearchParams(window.location.search).has("session")); }, 0); const timer = window.setInterval(loadHealth, 5000); return () => { window.clearTimeout(initial); window.clearInterval(timer); }; }, [load, loadHealth]);
  const sync = () => run(async () => {
    try { await api("/sync", { method: "POST", headers: actionHeaders, body: "{}" }); setNotice("同步已完成"); await loadHealth(); }
    catch (error) { setNotice(error instanceof Error ? error.message : "同步失败"); }
  });
  const save = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run(async () => {
      try { const next = await api<Policy>("/acceptance-policy", { method: "POST", headers: actionHeaders, body: JSON.stringify(policy) }); setPolicy(next); setSaved(next); setNotice("策略已保存，后续验收与对账按新配置执行。"); }
      catch (error) { setNotice(error instanceof Error ? error.message : "保存失败"); }
    });
  };
  const duration = (key: "missing_session_archive_ms" | "stale_inactive_archive_ms" | "ended_session_threshold_ms", label: string, unit: number) => <label className="policy-duration">{label}<input type="number" min="0" step="any" required value={Number.isNaN(policy![key]) ? "" : policy![key] / unit} onChange={event => setPolicy({ ...policy!, [key]: event.target.value === "" ? NaN : Math.round(Number(event.target.value) * unit) })} /></label>;
  const flag = (key: "auto_accept_ready" | "auto_archive_missing_session" | "auto_archive_stale_inactive", label: string) => <label className="console-check"><input type="checkbox" checked={policy![key]} onChange={event => setPolicy({ ...policy!, [key]: event.target.checked })} />{label}</label>;
  return <><header className="task-header"><div><p>SERVICE SETTINGS</p><h1>设置</h1><small>本地服务状态与验收、归档策略。</small></div><button disabled={busy} onClick={() => { if (!dirty || window.confirm("刷新会丢弃未保存的策略更改，是否继续？")) void load(); }}>刷新</button></header>
    <p role="status">{busy ? "正在处理…" : notice}</p>
    <section className="console-card service-status"><div><h2>本地服务与数据来源</h2><p>状态：{health?.ok ? "正常" : "未连接"} · 运行时间：{health?.control?.uptimeSeconds ?? "—"} 秒</p><p>Dashboard：{health ? health.dashboard?.readable ? "可读" : "不可读" : "未知"} · Ledger：{health ? health.ledger?.readable && health.ledger?.eventsReadable ? "可读" : "不可读" : "未知"} · Watcher：{health ? health.watcher?.healthy ? "健康" : "需关注" : "未知"}</p>{healthError && <p role="alert">{healthError}</p>}</div><button disabled={busy} onClick={sync}>立即同步</button></section>
    <section className="console-card policy-settings"><h2>验收与归档策略</h2><p>只影响后续自动处理；strict 仍需人工验收。归档保留任务、契约及证据，可取消归档。</p>{policy ? <form onSubmit={save}><fieldset disabled={busy}>{flag("auto_accept_ready", "就绪自动收口（fast / standard）")}<div className="policy-row">{flag("auto_archive_missing_session", "会话缺失自动归档")}{duration("missing_session_archive_ms", "静默时长（小时）", 3600000)}</div><div className="policy-row">{flag("auto_archive_stale_inactive", "久置无活动自动归档")}{duration("stale_inactive_archive_ms", "无活动时长（天）", 86400000)}</div>{duration("ended_session_threshold_ms", "会话结束对账阈值（分钟）", 60000)}<p>忙碌会话、活跃 CLI 与维护进程等保护规则继续生效。</p><button disabled={!dirty}>保存策略</button>{dirty && <small> 有未保存的更改</small>}</fieldset></form> : <p>策略尚未载入，请刷新重试。</p>}</section>
    <details id="session-settings" open={advanced} onToggle={event => setAdvanced(event.currentTarget.open)}><summary>高级：门禁豁免白名单</summary>{advanced && <GateAllowlist />}</details><p className="settings-privacy">数据仅在本机保存，不上传会话内容。</p>
  </>;
}
