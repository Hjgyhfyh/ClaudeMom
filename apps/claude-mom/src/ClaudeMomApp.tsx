import { invoke } from "@tauri-apps/api/core";
import { ask, open } from "@tauri-apps/plugin-dialog";
import { Check, ChevronDown, Download, Eye, EyeOff, FolderOpen, Loader2, PackagePlus, Play, Plus, Puzzle, RefreshCw, Server, ShieldCheck, SlidersHorizontal, Square, Star, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IMPORT_SOURCES, SOURCE_LABELS, WINDOW_PRESETS, claudeState, compareVersions, configInputText, configValues, emptyProfile, extensionRuntimeNote, formatWindow, hostOf, isOk, localizedText, modelLabel, normalizeModels, profileProblem, setupSteps, type ClaudeConfig, type ClaudeStatus, type CommandResult, type ExtensionConfigField, type ExtensionInfo, type MarketEntry, type UpstreamBook, type UpstreamModel, type UpstreamProfile, templateLabel } from "./model";
import { checkForUpdate, currentVersion, downloadUpdate, installUpdate, type UpdateState } from "./updates";

type Tab = "upstream" | "claude" | "extensions";
type Notice = { text: string; tone: "ok" | "error" } | null;
type ClaudeAction = "launch" | "stop" | "trust" | "untrust" | "trust_machine" | "prepare" | "sync_sessions";

const actionConfirmation: Record<ClaudeAction, string> = {
  launch: "Claude Desktop запущен через локальный сервис.",
  stop: "Локальный сервис остановлен.",
  trust: "Доверие к локальному сертификату подтверждено.",
  untrust: "Доверие к локальному сертификату отозвано.",
  trust_machine: "Доверие к системному сертификату подтверждено.",
  prepare: "Локальные ресурсы подготовлены.",
  sync_sessions: "Синхронизация сеансов завершена.",
};

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export function ClaudeMomApp() {
  const [book, setBook] = useState<UpstreamBook>({ profiles: [], activeId: null });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<UpstreamProfile | null>(null);
  const [status, setStatus] = useState<ClaudeStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [tab, setTab] = useState<Tab>("upstream");
  const pending = useRef(false);

  const say = useCallback((text: string, tone: "ok" | "error" = "ok") => setNotice(text ? { text, tone } : null), []);
  // 提示过一会儿自己消失：成功的 5 秒，出错的 12 秒。
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), notice.tone === "error" ? 12000 : 5000);
    return () => clearTimeout(timer);
  }, [notice]);
  const [version, setVersion] = useState("");
  const [updatesConfigured, setUpdatesConfigured] = useState(false);
  const [update, setUpdate] = useState<UpdateState>({ phase: "idle" });

  const updatePending = useRef(false);

  useEffect(() => {
    void currentVersion().then(setVersion);
    void invoke<boolean>("claude_mom_updates_configured").then(setUpdatesConfigured).catch(() => undefined);
  }, []);

  const runUpdateCheck = useCallback(async (interactive = false) => {
    if (updatePending.current) return;
    updatePending.current = true;
    setUpdate({ phase: "checking" });
    try {
      const result = await checkForUpdate();
      if (result.phase === "failed") throw new Error(result.message);
      if (result.phase === "available") {
        const { update: packageUpdate, version } = result;
        setUpdate({ phase: "downloading", version, percent: null });
        try {
          await downloadUpdate(packageUpdate, (percent) => setUpdate({ phase: "downloading", version, percent }));
        } catch (cause) {
          await packageUpdate.close().catch(() => undefined);
          throw cause;
        }
      }
      setUpdate(result);
    } catch (cause) {
      const message = errorText(cause);
      setUpdate({ phase: "failed", message });
      if (interactive) say(`Не удалось загрузить обновление: ${message}`, "error");
    } finally {
      updatePending.current = false;
    }
  }, [say]);

  useEffect(() => {
    if (!updatesConfigured || !["idle", "latest", "failed"].includes(update.phase)) return;
    const timer = setTimeout(() => void runUpdateCheck(), update.phase === "idle" ? 5_000 : 60 * 60_000);
    return () => clearTimeout(timer);
  }, [runUpdateCheck, update.phase, updatesConfigured]);

  const runInstall = async () => {
    if (update.phase !== "available" || updatePending.current || pending.current || dirty || !status || statusError || status.claudeRunning || status.running) return;
    const { update: packageUpdate, version: target } = update;
    updatePending.current = true;
    pending.current = true;
    setBusy("install-update");
    setUpdate({ phase: "installing", version: target });
    try {
      await installUpdate(packageUpdate);
    } catch (cause) {
      await packageUpdate.close().catch(() => undefined);
      setUpdate({ phase: "failed", message: errorText(cause) });
      say(`Не удалось установить обновление: ${errorText(cause)}`, "error");
    } finally {
      updatePending.current = false;
      pending.current = false;
      setBusy(null);
    }
  };

  const acceptBook = useCallback((result: CommandResult<UpstreamBook>, keepSelection?: string | null) => {
    const next = { profiles: result.profiles ?? [], activeId: result.activeId ?? null };
    setBook(next);
    const wanted = keepSelection ?? null;
    const target = next.profiles.find((profile) => profile.id === wanted) ?? next.profiles.find((profile) => profile.id === next.activeId) ?? next.profiles[0] ?? null;
    setSelectedId(target?.id ?? null);
    setDraft(target ? { ...target } : null);
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const result = await invoke<CommandResult<ClaudeStatus>>("claude_local_status");
      if (!isOk(result)) throw new Error(result.message);
      setStatus(result);
      setStatusError(null);
    } catch (cause) {
      setStatusError(errorText(cause));
    }
  }, []);

  // 启动：读上游（同时切到完整功能模式、把选中的上游交给本地服务），再读 Claude 状态。
  useEffect(() => {
    void (async () => {
      try {
        const result = await invoke<CommandResult<UpstreamBook>>("claude_mom_load");
        acceptBook(result);
        if (!isOk(result)) say(result.message, "error");
      } catch (cause) {
        say(errorText(cause), "error");
      }
      await refreshStatus();
    })();
  }, [acceptBook, refreshStatus, say]);

  // Claude 开着或本地服务在跑时每 3 秒刷新一次状态；闲着不轮询（检测要查进程和证书）。
  useEffect(() => {
    if ((!status?.running && !status?.claudeRunning) || busy) return;
    const timer = setInterval(() => void refreshStatus(), 3000);
    return () => clearInterval(timer);
  }, [status?.running, status?.claudeRunning, busy, refreshStatus]);

  /** 同一时间只做一件事；结束后刷新状态。 */
  const run = async <T,>(label: string, task: () => Promise<T>): Promise<T | undefined> => {
    if (pending.current) return undefined;
    pending.current = true;
    setBusy(label);
    try {
      return await task();
    } catch (cause) {
      say(errorText(cause), "error");
      return undefined;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  };

  const claudeAction = (action: ClaudeAction) =>
    run(action, async () => {
      const result = await invoke<CommandResult<ClaudeStatus>>("claude_local_action", { action });
      if ("supported" in result) setStatus(result);
      if (isOk(result)) say(actionConfirmation[action]);
      else say(result.message, "error");
    });

  const configure = (patch: Partial<ClaudeConfig>) =>
    run("configure", async () => {
      if (!status) return;
      const config = { ...status.config, ...patch, enabled: true };
      const result = await invoke<CommandResult<ClaudeStatus>>("claude_local_configure", { config });
      if (isOk(result)) setStatus(result);
      else say(result.message, "error");
    });

  // 原生听写：Claude 开关、听写总开关、本地 SenseVoice 一起改（见 claude_mom_set_voice）。
  const setVoice = (enabled: boolean) =>
    run("voice", async () => {
      const result = await invoke<CommandResult<ClaudeStatus>>("claude_mom_set_voice", { enabled });
      if (isOk(result)) setStatus(result);
      say(result.message, isOk(result) ? "ok" : "error");
    });

  const bookCall = (label: string, command: string, args: Record<string, unknown>, keep?: string | null) =>
    run(label, async () => {
      const result = await invoke<CommandResult<UpstreamBook>>(command, args);
      acceptBook(result, keep);
      say(result.message, isOk(result) ? "ok" : "error");
      await refreshStatus();
      return result;
    });

  const active = book.profiles.find((profile) => profile.id === book.activeId) ?? null;
  const dirty = useMemo(() => {
    if (!draft) return false;
    const saved = book.profiles.find((profile) => profile.id === draft.id);
    return !saved || JSON.stringify(saved) !== JSON.stringify(draft);
  }, [book, draft]);

  const select = (id: string) => {
    const profile = book.profiles.find((item) => item.id === id);
    if (!profile) return;
    setSelectedId(id);
    setDraft({ ...profile });
    setTab("upstream");
  };

  const addProfile = () => {
    setSelectedId(null);
    setDraft(emptyProfile());
    setTab("upstream");
  };

  const saveDraft = async (activate: boolean) => {
    if (!draft) return;
    const problem = profileProblem(draft);
    if (problem) return say(problem, "error");
    const profile = { ...draft, models: normalizeModels(draft.models, draft.model) };
    const result = await bookCall("save", "claude_mom_save_profile", { profile, activate }, draft.id || undefined);
    // 新增的条目保存后才有 id：选中刚存的那条（列表最后一条或同名那条）。
    if (result && isOk(result) && !draft.id) {
      const created = [...(result.profiles ?? [])].reverse().find((item) => item.baseUrl === profile.baseUrl.trim().replace(/\/+$/, ""));
      if (created) {
        setSelectedId(created.id);
        setDraft({ ...created });
      }
    }
  };

  const fetchModels = () =>
    run("models", async () => {
      if (!draft) return;
      const result = await invoke<CommandResult<{ models: UpstreamModel[] }>>("claude_mom_fetch_models", { baseUrl: draft.baseUrl, apiKey: draft.apiKey });
      if (!isOk(result)) return say(result.message, "error");
      const ids = result.models.map((model) => model.id);
      setDraft((current) => {
        if (!current || current.id !== draft.id || current.baseUrl !== draft.baseUrl || current.apiKey !== draft.apiKey) return current;
        const model = current.model || ids[0] || "";
        const window = result.models.find((item) => item.id === model)?.contextWindow ?? current.contextWindow;
        const names = Object.fromEntries(result.models.filter((item) => item.displayName).map((item) => [item.id, item.displayName as string]));
        return { ...current, models: normalizeModels(ids, model), model, contextWindow: window ?? null, modelNames: { ...current.modelNames, ...names } };
      });
      say(result.message);
    });

  const state = statusError ? { text: "Не удалось проверить состояние Claude", tone: "warn" }
    : claudeState(status, busy === "launch" || busy === "stop" ? busy : null);
  const installBlocked = Boolean(busy || dirty || !status || statusError || status.claudeRunning || status.running);
  const steps = setupSteps(status, active);
  const canLaunch = Boolean(status?.supported && status.nodeAvailable && (status.caTrusted || status.config.threePMode) && active && !profileProblem(active));
  const showStop = Boolean(status?.running || status?.localProcess);

  const upstreamList = (
    <div className="cm-sublist">
      <div className="cm-sublist-head">
        <span>Провайдеры</span>
        <span className="cm-field-hint">Запросы идут через активного провайдера</span>
      </div>
      <nav className="cm-list" aria-label="Провайдеры">
        {book.profiles.map((profile) => (
          <button
            aria-current={profile.id === selectedId ? "true" : undefined}
            className="cm-item"
            key={profile.id}
            onClick={() => select(profile.id)}
            onDoubleClick={() => void bookCall("activate", "claude_mom_set_active", { id: profile.id }, profile.id)}
            title="Двойной щелчок делает провайдера активным"
            type="button"
          >
            <span className="cm-radio" data-on={profile.id === book.activeId || undefined} />
            <span className="cm-item-text">
              <span className="cm-item-name">{profile.name || hostOf(profile.baseUrl)}</span>
              <span className="cm-item-sub">{profile.model ? modelLabel(profile, profile.model) : hostOf(profile.baseUrl)}</span>
            </span>
            {profile.source !== "manual" ? <span className="cm-tag">{SOURCE_LABELS[profile.source] ?? profile.source}</span> : null}
          </button>
        ))}
        {draft && !draft.id ? (
          <div className="cm-item" aria-current="true">
            <span className="cm-radio" />
            <span className="cm-item-text"><span className="cm-item-name">Новый провайдер</span><span className="cm-item-sub">Не сохранено</span></span>
          </div>
        ) : null}
        {!book.profiles.length && !draft ? <p className="cm-empty">Добавьте провайдера вручную или импортируйте его из cc-switch, Magpie или Codex++.</p> : null}
      </nav>
      <div className="cm-sublist-foot">
        <button className="cm-btn cm-btn-quiet" onClick={addProfile} type="button"><Plus />Добавить</button>
        <ImportMenu disabled={busy !== null} onPick={(source) => void bookCall("import", "claude_mom_import", { source }, selectedId)} />
      </div>
    </div>
  );

  const nav: { id: Tab; label: string; icon: ReactNode }[] = [
    { id: "upstream", label: "Провайдеры", icon: <Server /> },
    { id: "claude", label: "Настройки Claude", icon: <SlidersHorizontal /> },
    { id: "extensions", label: "Расширения", icon: <Puzzle /> },
  ];

  return (
    <div className="cm-shell">
      <aside className="cm-side">
        <div className="cm-side-head" data-tauri-drag-region>
          <span className="cm-brand">ClaudeMom</span>
        </div>
        <nav className="cm-nav" aria-label="Разделы">
          {nav.map((item) => (
            <button aria-current={tab === item.id ? "page" : undefined} className="cm-nav-item" key={item.id} onClick={() => setTab(item.id)} type="button">
              {item.icon}{item.label}
            </button>
          ))}
        </nav>
        <div className="cm-side-foot">
          <span>ClaudeMom {version}</span>
          {status?.version ? <span>Claude {status.version}</span> : null}
          {update.phase === "available" ? (
            <button className="cm-update-chip" disabled={installBlocked} onClick={() => void runInstall()} title={installBlocked ? "Для установки сохраните правки и завершите Claude" : undefined} type="button">Установить {update.version}</button>
          ) : update.phase === "downloading" ? (
            <span className="cm-update-chip">Загрузка обновления{update.percent != null ? ` · ${update.percent}%` : "…"}</span>
          ) : update.phase === "installing" ? (
            <span className="cm-update-chip">Установка {update.version}…</span>
          ) : updatesConfigured ? (
            <button className="cm-link" disabled={update.phase === "checking"} onClick={() => void runUpdateCheck(true)} type="button">
              {update.phase === "checking" ? "Проверка…" : update.phase === "latest" ? "Установлена последняя версия" : "Проверить обновления"}
            </button>
          ) : null}
        </div>
      </aside>

      <main className="cm-main">
        <header className="cm-toolbar" data-tauri-drag-region>
          <span className="cm-dot" data-tone={state.tone} />
          <div className="cm-toolbar-text" data-tauri-drag-region>
            <strong>{state.text}</strong>
            <span>
              {!status?.supported && status ? "Установите официальный Claude Desktop" : active ? `Активный провайдер: ${active.name} · ${active.model ? modelLabel(active, active.model) : "Модель не выбрана"}` : "Провайдеры не добавлены"}
            </span>
          </div>
          <div className="cm-toolbar-actions">
            <button aria-label="Проверить снова" className="cm-icon" disabled={busy !== null} onClick={() => void run("detect", refreshStatus)} title="Проверить снова" type="button">
              <RefreshCw className={busy === "detect" ? "cm-spin" : undefined} />
            </button>
            {showStop ? (
              <button className="cm-btn" disabled={busy !== null} onClick={() => void claudeAction("stop")} type="button"><Square />Остановить</button>
            ) : null}
            <button className="cm-btn cm-btn-primary" disabled={busy !== null || Boolean(statusError) || !canLaunch || Boolean(status?.claudeRunning)} onClick={() => void claudeAction("launch")} title={status?.claudeRunning ? "Полностью завершите Claude перед запуском" : undefined} type="button">
              {busy === "launch" ? <Loader2 className="cm-spin" /> : <Play />}Запустить Claude
            </button>
          </div>
        </header>

        {steps.length || statusError || status?.needsRestart || status?.warning ? (
          <div className="cm-banners">
            {statusError ? <div className="cm-banner"><span>{statusError}</span></div> : null}
            {steps.map((step) => (
              <div className="cm-banner" key={step.id}>
                <span>{step.text}</span>
                {step.id === "trust" ? (
                  <button className="cm-btn cm-btn-small" disabled={busy !== null} onClick={() => void claudeAction("trust")} type="button"><ShieldCheck />Доверять сертификату</button>
                ) : step.id === "upstream" && !draft ? (
                  <button className="cm-btn cm-btn-small" onClick={addProfile} type="button"><Plus />Добавить провайдера</button>
                ) : null}
              </div>
            ))}
            {status?.needsRestart ? <div className="cm-banner" data-tone="info"><span>Чтобы применить настройки, полностью завершите Claude и запустите его снова.</span></div> : null}
            {status?.warning && !steps.length ? <div className="cm-banner"><span>{status.warning}</span></div> : null}
          </div>
        ) : null}

        {tab === "upstream" ? (
          <div className="cm-split">
            {upstreamList}
            <section className="cm-body">
              {draft ? (
                <UpstreamEditor
                  active={draft.id !== "" && draft.id === book.activeId}
                  busy={busy}
                  dirty={dirty}
                  draft={draft}
                  onActivate={() => void bookCall("activate", "claude_mom_set_active", { id: draft.id }, draft.id)}
                  onChange={setDraft}
                  onDelete={() => void bookCall("delete", "claude_mom_delete_profile", { id: draft.id })}
                  onDiscard={() => {
                    const saved = book.profiles.find((profile) => profile.id === draft.id);
                    if (saved) setDraft({ ...saved });
                    else acceptBook({ ...book, status: "ok", message: "" });
                  }}
                  onFetchModels={() => void fetchModels()}
                  onSave={(activate) => void saveDraft(activate)}
                />
              ) : (
                <div className="cm-placeholder">
                  <p>Выберите провайдера или добавьте нового.</p>
                  <button className="cm-btn" onClick={addProfile} type="button"><Plus />Добавить провайдера</button>
                </div>
              )}
            </section>
          </div>
        ) : (
          <section className="cm-body">
            {tab === "extensions" ? (
              <Extensions onNotice={say} threePMode={Boolean(status?.config.threePMode)} />
            ) : (
              <ClaudeSettings
                busy={busy}
                onAction={(action) => void claudeAction(action)}
                onConfigure={(patch) => void configure(patch)}
                onVoice={(enabled) => void setVoice(enabled)}
                status={status}
              />
            )}
          </section>
        )}

        <footer className="cm-status">
          <span>{status?.port ? `Локальный сервис · порт ${status.port}` : "Локальный сервис остановлен"}</span>
          {notice ? (
            <span className="cm-notice" data-tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
              {notice.text}
              <button aria-label="Закрыть уведомление" onClick={() => setNotice(null)} type="button"><X /></button>
            </span>
          ) : null}
        </footer>
      </main>
    </div>
  );
}

function ImportMenu({ disabled, onPick }: { disabled: boolean; onPick: (source: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  return (
    <div className="cm-menu-anchor" ref={ref}>
      <button aria-expanded={open} className="cm-btn cm-btn-quiet" disabled={disabled} onClick={() => setOpen((value) => !value)} type="button">
        <Download />Импорт<ChevronDown className="cm-chevron" />
      </button>
      {open ? (
        <div className="cm-menu" role="menu">
          {IMPORT_SOURCES.map((source) => (
            <button key={source.id} onClick={() => { setOpen(false); onPick(source.id); }} role="menuitem" type="button">
              <strong>{source.label}</strong>
              <span>{source.detail}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="cm-field">
      <span className="cm-field-label">{label}</span>
      <span className="cm-field-control">{children}</span>
      {hint ? <span className="cm-field-hint">{hint}</span> : null}
    </label>
  );
}

/** 全局页的标题：写明对所有上游生效，免得以为跟着左边选的上游走。 */
function PageHead({ title, hint, children }: { title: string; hint: string; children?: ReactNode }) {
  return (
    <header className="cm-page-head">
      <div className="cm-grow">
        <h2>{title}<span className="cm-tag">Для всех провайдеров</span></h2>
        <p className="cm-field-hint">{hint}</p>
      </div>
      {children}
    </header>
  );
}

function UpstreamEditor({ draft, active, dirty, busy, onChange, onSave, onActivate, onDelete, onDiscard, onFetchModels }: {
  draft: UpstreamProfile;
  active: boolean;
  dirty: boolean;
  busy: string | null;
  onChange: (next: UpstreamProfile) => void;
  onSave: (activate: boolean) => void;
  onActivate: () => void;
  onDelete: () => void;
  onDiscard: () => void;
  onFetchModels: () => void;
}) {
  const [showKey, setShowKey] = useState(false);
  const [newModel, setNewModel] = useState("");
  // 地址和 Key 填好以后很少改：默认收成一行，新建或没填时才展开。
  const [editConnection, setEditConnection] = useState(!draft.id || !draft.baseUrl);
  useEffect(() => setEditConnection(!draft.id || !draft.baseUrl), [draft.id]);
  const set = (patch: Partial<UpstreamProfile>) => onChange({ ...draft, ...patch });
  const preset = WINDOW_PRESETS.find((item) => item.value === draft.contextWindow);
  const options = draft.model && !draft.models.includes(draft.model) ? [draft.model, ...draft.models] : draft.models;
  const addModel = () => {
    const model = newModel.trim();
    if (!model) return;
    set({ models: normalizeModels([...draft.models, model]), model: draft.model || model });
    setNewModel("");
  };
  return (
    <div className="cm-editor">
      <div className="cm-editor-head">
        <input aria-label="Название" className="cm-title-input" onChange={(event) => set({ name: event.currentTarget.value })} placeholder={hostOf(draft.baseUrl) || "Новый провайдер"} value={draft.name} />
        {active ? <span className="cm-tag" data-tone="ok"><Check />Активен</span> : null}
      </div>

      <section className="cm-card">
        <div className="cm-card-label">Подключение</div>
        {editConnection ? (
          <div className="cm-form">
            <Field label="Base URL">
              <input autoComplete="off" onChange={(event) => set({ baseUrl: event.currentTarget.value })} placeholder="https://api.example.com" spellCheck={false} value={draft.baseUrl} />
            </Field>
            <Field label="Key">
              <input autoComplete="off" onChange={(event) => set({ apiKey: event.currentTarget.value })} placeholder="sk-…" spellCheck={false} type={showKey ? "text" : "password"} value={draft.apiKey} />
              <button aria-label={showKey ? "Скрыть ключ" : "Показать ключ"} className="cm-icon" onClick={() => setShowKey((value) => !value)} type="button">{showKey ? <EyeOff /> : <Eye />}</button>
            </Field>
          </div>
        ) : (
          <div className="cm-card-line">
            <span className="cm-mono cm-ellipsis" title={draft.baseUrl}>{draft.baseUrl}</span>
            {draft.source !== "manual" ? <span className="cm-tag">Источник: {SOURCE_LABELS[draft.source] ?? draft.source}</span> : null}
            <button className="cm-link" onClick={() => setEditConnection(true)} type="button">Изменить</button>
          </div>
        )}
      </section>

      <section className="cm-card">
        <div className="cm-card-label">Модель</div>
        <div className="cm-card-line">
          {options.length ? (
            <select aria-label="Модель по умолчанию" className="cm-grow" onChange={(event) => set({ model: event.currentTarget.value })} value={draft.model}>
              {!draft.model ? <option value="">Выберите модель по умолчанию</option> : null}
              {options.map((model) => <option key={model} value={model}>{modelLabel(draft, model)}</option>)}
            </select>
          ) : (
            <input aria-label="Модель по умолчанию" className="cm-grow" onChange={(event) => set({ model: event.currentTarget.value })} placeholder="Загрузите список или введите имя модели" spellCheck={false} value={draft.model} />
          )}
          <button aria-label="Загрузить модели" className="cm-icon" disabled={busy !== null || !draft.baseUrl.trim()} onClick={onFetchModels} title="Загрузить список моделей у провайдера" type="button">
            {busy === "models" ? <Loader2 className="cm-spin" /> : <RefreshCw />}
          </button>
        </div>
        {draft.models.length > 1 ? <p className="cm-field-hint">Дополнительных моделей в Claude: {draft.models.length - 1}.</p> : null}
      </section>

      <details className="cm-more">
        <summary>Дополнительно</summary>
        <div className="cm-form">
          <Field hint="Для генерации заголовков и других коротких задач. Пустое поле оставляет модель по умолчанию." label="Быстрая модель">
            <select onChange={(event) => set({ smallModel: event.currentTarget.value })} value={draft.smallModel}>
              <option value="">Как модель по умолчанию</option>
              {options.map((model) => <option key={model} value={model}>{modelLabel(draft, model)}</option>)}
            </select>
          </Field>
          <Field label="Окно контекста">
            <select onChange={(event) => set({ contextWindow: event.currentTarget.value === "" ? null : Number(event.currentTarget.value) })} value={draft.contextWindow == null ? "" : String(draft.contextWindow)}>
              {WINDOW_PRESETS.map((item) => <option key={item.label} value={item.value == null ? "" : String(item.value)}>{item.label}</option>)}
              {!preset && draft.contextWindow ? <option value={String(draft.contextWindow)}>{formatWindow(draft.contextWindow)}</option> : null}
            </select>
          </Field>
          <div className="cm-field">
            <span className="cm-field-label">Доступные модели</span>
            <div className="cm-chips">
              {draft.models.map((model) => (
                <span className="cm-chip" data-primary={model === draft.model || undefined} key={model}>
                  <button onClick={() => set({ model })} title={`${model} — использовать по умолчанию`} type="button">{modelLabel(draft, model)}</button>
                  <button aria-label={`Убрать ${model}`} onClick={() => set({ models: draft.models.filter((item) => item !== model), model: draft.model === model ? "" : draft.model })} type="button"><X /></button>
                </span>
              ))}
              <input
                aria-label="Добавить модель"
                className="cm-chip-input"
                onChange={(event) => setNewModel(event.currentTarget.value)}
                onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addModel(); } }}
                placeholder="Введите имя модели и нажмите Enter"
                spellCheck={false}
                value={newModel}
              />
            </div>
          </div>
          {draft.id ? (
            <div className="cm-row-actions">
              <button className="cm-btn cm-btn-small cm-btn-danger" disabled={busy !== null} onClick={onDelete} type="button"><Trash2 />Удалить провайдера</button>
            </div>
          ) : null}
        </div>
      </details>

      {dirty || (draft.id && !active) ? (
        <div className="cm-editor-foot">
          <span className="cm-spacer" />
          {dirty ? <button className="cm-btn cm-btn-quiet" disabled={busy !== null} onClick={onDiscard} type="button">Отменить изменения</button> : null}
          {!dirty && draft.id && !active ? <button className="cm-btn cm-btn-primary" disabled={busy !== null} onClick={onActivate} type="button">Активировать</button> : null}
          {dirty ? <button className="cm-btn" disabled={busy !== null} onClick={() => onSave(false)} type="button">Сохранить</button> : null}
          {dirty ? <button className="cm-btn cm-btn-primary" disabled={busy !== null} onClick={() => onSave(true)} type="button">Сохранить и активировать</button> : null}
        </div>
      ) : null}
    </div>
  );
}

function Toggle({ label, detail, hint, checked, disabled, onChange }: { label: string; detail?: string; hint?: string; checked: boolean; disabled?: boolean; onChange: (next: boolean) => void }) {
  return (
    <label className="cm-toggle-row" title={detail}>
      <span className="cm-toggle-text">
        <span>{label}</span>
        {hint ? <span className="cm-field-hint">{hint}</span> : null}
      </span>
      <input checked={checked} disabled={disabled} onChange={(event) => onChange(event.currentTarget.checked)} type="checkbox" />
      <span aria-hidden="true" className="cm-switch" />
    </label>
  );
}

type ExtensionsResult = CommandResult<{ extensions: ExtensionInfo[] }>;
type MarketResult = CommandResult<{ entries: MarketEntry[] }>;
const MARKET_REPO_URL = "https://github.com/BigPizzaV3/claude-mom-extensions";

/** 一个拓展包的配置表单：清单里声明了哪些项就画哪些。密钥项读回来是打码的，不动它就保留原值。 */
function ExtensionConfig({ item, busy, onSave, onNotice }: {
  item: ExtensionInfo;
  busy: boolean;
  onSave: (values: Record<string, unknown>) => void;
  onNotice: (text: string, tone?: "ok" | "error") => void;
}) {
  const saved = JSON.stringify(item.config ?? {});
  const fromSaved = () => Object.fromEntries(item.configSchema.map((field) => [field.key, configInputText(field, item.config?.[field.key])]));
  const [draft, setDraft] = useState<Record<string, string>>(fromSaved);
  // 保存后列表带回新的生效值：表单跟上。别的操作刷新列表时值没变，不动正在填的内容。
  useEffect(() => setDraft(fromSaved()), [saved]);
  const set = (key: string, text: string) => setDraft((current) => ({ ...current, [key]: text }));
  const save = () => {
    const result = configValues(item.configSchema, draft);
    if ("error" in result) onNotice(result.error, "error");
    else onSave(result.values);
  };
  const control = (field: ExtensionConfigField) => {
    const value = draft[field.key] ?? "";
    const label = localizedText(field.title) || field.key;
    switch (field.type) {
      case "boolean":
        return <input aria-label={label} checked={value === "true"} onChange={(event) => set(field.key, String(event.currentTarget.checked))} type="checkbox" />;
      case "select":
        return (
          <select aria-label={label} onChange={(event) => set(field.key, event.currentTarget.value)} value={value}>
            {field.options.map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}
          </select>
        );
      case "text":
      case "array":
      case "object":
        return <textarea aria-label={label} onChange={(event) => set(field.key, event.currentTarget.value)} rows={field.type === "text" ? 3 : 4} spellCheck={false} value={value} />;
      case "number":
        return <input aria-label={label} inputMode="decimal" onChange={(event) => set(field.key, event.currentTarget.value)} spellCheck={false} value={value} />;
      default:
        return <input aria-label={label} onChange={(event) => set(field.key, event.currentTarget.value)} spellCheck={false} type={field.secret ? "password" : "text"} value={value} />;
    }
  };
  return (
    <div className="cm-form cm-ext-config">
      {item.configSchema.map((field) => {
        const hint = [
          localizedText(field.description),
          field.secret ? "Значение доступно только фоновому процессу расширения." : "",
          field.type === "array" ? "Введите JSON-массив." : field.type === "object" ? "Введите JSON-объект." : "",
        ].filter(Boolean).join(" ");
        return <Field hint={hint || undefined} key={field.key} label={localizedText(field.title) || field.key}>{control(field)}</Field>;
      })}
      <div className="cm-row-actions">
        <button className="cm-btn cm-btn-small cm-btn-primary" disabled={busy} onClick={save} type="button">Сохранить настройки</button>
      </div>
    </div>
  );
}

/**
 * 扩展：注入 Claude 页面的包，本地导入或从市场装。两种格式在同一个列表里：页面扩展（manifest.json，js / css），
 * 和 Codex++ 拓展包（codexpp.json，带页面接口、配置和后台）。开关、安装、删除、改设置都是刷新 Claude 页面就生效。
 */
function Extensions({ threePMode, onNotice }: { threePMode: boolean; onNotice: (text: string, tone?: "ok" | "error") => void }) {
  const [items, setItems] = useState<ExtensionInfo[] | null>(null);
  const [market, setMarket] = useState<MarketEntry[] | null>(null);
  const [marketError, setMarketError] = useState<string | null>(null);
  const [view, setView] = useState<"installed" | "market">("installed");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [configOpen, setConfigOpen] = useState<string | null>(null);

  const call = async (label: string, command: string, args: Record<string, unknown> = {}) => {
    setBusy(label);
    try {
      const result = await invoke<ExtensionsResult>(command, args);
      setItems(result.extensions ?? []);
      if (result.message) onNotice(result.message, isOk(result) ? "ok" : "error");
    } catch (cause) {
      onNotice(errorText(cause), "error");
    } finally {
      setBusy(null);
    }
  };

  const loadMarket = useCallback(async () => {
    setMarketError(null);
    try {
      const result = await invoke<MarketResult>("claude_local_extension_market");
      if (isOk(result)) setMarket(result.entries);
      else setMarketError(result.message);
    } catch (cause) {
      setMarketError(errorText(cause));
    }
  }, []);

  useEffect(() => {
    void invoke<ExtensionsResult>("claude_local_extensions")
      .then((result) => setItems(result.extensions ?? []))
      .catch((cause) => onNotice(errorText(cause), "error"));
    // 市场也顺手读一次：已安装的扩展据此提示更新；读不到只在市场页里说。
    void loadMarket();
    // 只在打开这一页时读一次；之后每个操作都会带回最新列表。
  }, []);

  const importPackage = async () => {
    const path = await open({
      directory: false,
      multiple: false,
      title: "Выберите архив .zip либо файл manifest.json или codexpp.json",
      filters: [{ name: "Пакет расширения", extensions: ["zip", "json"] }],
    });
    if (typeof path === "string") await call("import", "claude_local_extension_import", { path });
  };

  const toggle = async (item: ExtensionInfo, enabled: boolean) => {
    // 带后台的拓展包：启用前说清楚它会在本机运行什么。
    if (enabled && item.capabilities.includes("backend")) {
      const yes = await ask(
        `Расширение «${item.name}» запускает локальные сценарии Node.js с вашими правами. Они могут читать и записывать файлы и обращаться к сети.\n\nВключайте только расширения, которым доверяете. Включить?`,
        { title: "Включить расширение с фоновым процессом", kind: "warning", okLabel: "Включить", cancelLabel: "Отмена" },
      );
      if (!yes) return;
    }
    await call(`enable:${item.id}`, "claude_local_extension_enable", { id: item.id, enabled });
  };

  const remove = async (item: ExtensionInfo) => {
    const yes = await ask(`Удалить «${item.name}» вместе с папкой расширения?`, { title: "Удалить расширение", kind: "warning", okLabel: "Удалить", cancelLabel: "Отмена" });
    if (yes) await call(`remove:${item.id}`, "claude_local_extension_remove", { id: item.id });
  };

  const install = async (entry: MarketEntry, update: boolean) => {
    if (entry.source === "community" && !update) {
      const yes = await ask(
        `Расширение «${entry.name}» из ${entry.repo} не прошло официальную проверку.\n\nОно может читать содержимое страницы Claude, включая разговоры. Установить?`,
        { title: "Установить расширение сообщества", kind: "warning", okLabel: "Установить", cancelLabel: "Отмена" },
      );
      if (!yes) return;
    }
    await call(`install:${entry.id}`, "claude_local_extension_install", { entry });
  };

  const openPage = (url: string) =>
    void invoke<CommandResult<object>>("claude_local_extension_open_page", { url }).then((result) => {
      if (!isOk(result)) onNotice(result.message, "error");
    });

  if (!items) return <div className="cm-placeholder"><Loader2 className="cm-spin" /></div>;
  const installed = new Map(items.map((item) => [item.id, item]));
  const updates = new Map((market ?? [])
    .filter((entry) => {
      const local = installed.get(entry.id);
      // 市场里收的是页面扩展；手动导入的同名拓展包不拿市场的版本来比。
      return local && !local.builtin && local.format === "manifest" && compareVersions(entry.version, local.version) > 0;
    })
    .map((entry) => [entry.id, entry]));
  const needle = query.trim().toLowerCase();
  const shown = (market ?? []).filter((entry) => !needle || [entry.name, entry.id, entry.author, entry.description, entry.repo].some((text) => text.toLowerCase().includes(needle)));

  return (
    <div className="cm-settings">
      <PageHead hint="Сценарии, стили и пакеты Codex++ для Claude. После изменений обновите страницу Claude (Cmd/Ctrl+R)." title="Расширения">
        <button className="cm-btn" disabled={busy !== null} onClick={() => void call("open", "claude_local_extension_open_folder")} type="button"><FolderOpen />Открыть папку</button>
        <button className="cm-btn" disabled={busy !== null} onClick={() => void importPackage()} type="button">
          {busy === "import" ? <Loader2 className="cm-spin" /> : <PackagePlus />}Импортировать расширение
        </button>
      </PageHead>
      {threePMode ? <p className="cm-warn-text">Расширения доступны в режиме сохранённой версии интерфейса Claude.</p> : null}
      <div className="cm-card-line">
        <div className="cm-seg" role="tablist">
          <button aria-selected={view === "installed"} onClick={() => setView("installed")} role="tab" type="button">
            Установлено<span className="cm-seg-count">{items.length}</span>
          </button>
          <button aria-selected={view === "market"} onClick={() => setView("market")} role="tab" type="button">
            Каталог{updates.size ? <span className="cm-seg-count" data-tone="accent">Обновлений: {updates.size}</span> : null}
          </button>
        </div>
        <span className="cm-spacer" />
        {view === "market" ? (
          <>
            <input aria-label="Поиск расширений" className="cm-search" onChange={(event) => setQuery(event.currentTarget.value)} placeholder="Название, автор или описание" value={query} />
            <button aria-label="Обновить каталог" className="cm-icon" disabled={busy !== null} onClick={() => { setMarket(null); void loadMarket(); }} title="Обновить каталог" type="button">
              <RefreshCw className={market === null && !marketError ? "cm-spin" : undefined} />
            </button>
          </>
        ) : null}
      </div>

      {view === "installed" ? (
        <>
          <p className="cm-field-hint">Расширения могут читать содержимое страницы Claude, включая разговоры. Устанавливайте только пакеты, которым доверяете.</p>
          {items.map((item) => {
            const update = updates.get(item.id);
            const running = extensionRuntimeNote(item);
            return (
              <section className="cm-card" key={item.id}>
                <label className="cm-toggle-row">
                  <span className="cm-toggle-text">
                    <span className="cm-card-line">
                      <strong className="cm-ext-name">{item.name}</strong>
                      {item.version ? <span className="cm-tag cm-mono">v{item.version}</span> : null}
                      {item.builtin ? <span className="cm-tag">Встроено</span> : null}
                      {item.format === "codexpp" ? <span className="cm-tag">Пакет Codex++</span> : null}
                      {item.capabilities.includes("backend") ? <span className="cm-tag">Фоновый процесс</span> : null}
                    </span>
                    {item.error
                      ? <span className="cm-warn-text cm-ext-desc">Ошибка в манифесте: {item.error}</span>
                      : <span className="cm-field-hint cm-ext-desc">{item.description || "Нет описания"}</span>}
                    {running ? <span className="cm-ext-note" data-tone={running.tone}>{running.text}</span> : null}
                    {item.notes.map((note) => <span className="cm-ext-note" data-tone="muted" key={note}>{note}</span>)}
                  </span>
                  <input
                    checked={item.enabled}
                    disabled={busy !== null || (Boolean(item.error) && !item.enabled)}
                    onChange={(event) => void toggle(item, event.currentTarget.checked)}
                    type="checkbox"
                  />
                  <span aria-hidden="true" className="cm-switch" />
                </label>
                <div className="cm-card-line cm-field-hint">
                  <span className="cm-mono">{item.id}</span>
                  {item.author ? <span>· {item.author}</span> : null}
                  <span className="cm-spacer" />
                  {item.configSchema.length ? (
                    <button
                      aria-expanded={configOpen === item.id}
                      className="cm-btn cm-btn-small"
                      onClick={() => setConfigOpen(configOpen === item.id ? null : item.id)}
                      type="button"
                    ><SlidersHorizontal />Настройки</button>
                  ) : null}
                  {update ? (
                    <button className="cm-btn cm-btn-small cm-btn-primary" disabled={busy !== null} onClick={() => void install(update, true)} type="button">
                      {busy === `install:${item.id}` ? <Loader2 className="cm-spin" /> : <Download />}Обновить до {update.version}
                    </button>
                  ) : null}
                  {item.builtin ? null : (
                    <button className="cm-btn cm-btn-small cm-btn-danger" disabled={busy !== null} onClick={() => void remove(item)} type="button"><Trash2 />Удалить</button>
                  )}
                </div>
                {configOpen === item.id && item.configSchema.length ? (
                  <ExtensionConfig
                    busy={busy !== null}
                    item={item}
                    onNotice={onNotice}
                    onSave={(values) => void call(`config:${item.id}`, "claude_local_extension_config", { id: item.id, values })}
                  />
                ) : null}
              </section>
            );
          })}
          <p className="cm-field-hint">
            Укажите id, name, version, author, description, scripts (.js) и styles (.css) в manifest.json. Импортируйте этот файл или архив .zip со всей папкой.
          </p>
          <p className="cm-field-hint">
            Также поддерживаются пакеты Codex++ с файлом codexpp.json. Для страницы Claude используйте renderer, styles и methods в claudeDesktop. Из сценария доступны API codexPlus, настройки и фоновый процесс пакета.
          </p>
        </>
      ) : (
        <>
          {marketError ? (
            <div className="cm-card">
              <span className="cm-warn-text">{marketError}</span>
              <div className="cm-row-actions"><button className="cm-btn cm-btn-small" onClick={() => void loadMarket()} type="button"><RefreshCw />Повторить</button></div>
            </div>
          ) : market === null ? (
            <div className="cm-placeholder cm-market-loading"><Loader2 className="cm-spin" /></div>
          ) : !shown.length ? (
            <p className="cm-field-hint">{needle ? "Расширения не найдены." : "Каталог пока пуст."}</p>
          ) : (
            shown.map((entry) => {
              const local = installed.get(entry.id);
              const label = `install:${entry.id}`;
              return (
                <section className="cm-card" key={`${entry.repo}/${entry.id}`}>
                  <div className="cm-card-line">
                    <strong className="cm-ext-name">{entry.name}</strong>
                    <span className="cm-tag cm-mono">v{entry.version}</span>
                    {entry.source === "official"
                      ? <span className="cm-tag" data-tone="ok"><ShieldCheck />Проверено</span>
                      : <span className="cm-tag">Сообщество</span>}
                    {entry.source === "community" && entry.stars ? <span className="cm-field-hint"><Star className="cm-star" />{entry.stars}</span> : null}
                    <span className="cm-spacer" />
                    {local?.builtin ? (
                      <span className="cm-tag">Встроено</span>
                    ) : updates.has(entry.id) ? (
                      <button className="cm-btn cm-btn-small cm-btn-primary" disabled={busy !== null} onClick={() => void install(entry, true)} type="button">
                        {busy === label ? <Loader2 className="cm-spin" /> : <Download />}Обновить до {entry.version}
                      </button>
                    ) : local ? (
                      <span className="cm-tag" data-tone="ok"><Check />Установлено</span>
                    ) : (
                      <button className="cm-btn cm-btn-small cm-btn-primary" disabled={busy !== null} onClick={() => void install(entry, false)} type="button">
                        {busy === label ? <Loader2 className="cm-spin" /> : <Download />}Установить
                      </button>
                    )}
                  </div>
                  <span className="cm-field-hint cm-ext-desc">{entry.description || "Нет описания"}</span>
                  <div className="cm-card-line cm-field-hint">
                    <span className="cm-mono">{entry.id}</span>
                    {entry.author ? <span>· {entry.author}</span> : null}
                    <span className="cm-spacer" />
                    <button className="cm-link" onClick={() => openPage(entry.url)} title={entry.url} type="button">{entry.repo}</button>
                  </div>
                </section>
              );
            })
          )}
          <p className="cm-field-hint">
            Проверенные расширения публикуются в репозитории claude-mom-extensions. Пакеты сообщества размещены в репозиториях авторов.
            Хотите опубликовать расширение? <button className="cm-link" onClick={() => openPage(MARKET_REPO_URL)} type="button">Инструкция</button>
          </p>
        </>
      )}
    </div>
  );
}

type ModelState = { modelReady: boolean; phase?: string; completedBytes?: number; totalBytes?: number; message?: string };

/** 本地 SenseVoice 模型：状态、下载（约 230MB，和 Codex++ 共用 ~/.codex/speech-to-text）。 */
function VoiceModel({ onReady }: { onReady: () => void }) {
  const [state, setState] = useState<ModelState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try { setState(await invoke<ModelState>("dictation_local_model_status")); } catch (cause) { setError(errorText(cause)); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  const downloading = state?.phase === "downloading";
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(() => void refresh(), 1000);
    return () => clearInterval(timer);
  }, [downloading, refresh]);
  const download = async () => {
    setError(null);
    setState((current) => ({ ...(current ?? { modelReady: false }), phase: "downloading", completedBytes: 0 }));
    try {
      const result = await invoke<CommandResult<ModelState>>("download_dictation_local_model");
      if (!isOk(result)) setError(result.message);
      else onReady();
    } catch (cause) {
      setError(errorText(cause));
    }
    await refresh();
  };
  if (!state) return null;
  const percent = state.totalBytes ? Math.min(100, Math.round(((state.completedBytes ?? 0) / state.totalBytes) * 100)) : 0;
  return (
    <div className="cm-row-actions cm-voice-model">
      <span className="cm-field-hint">
        {state.modelReady ? "Локальная модель распознавания речи SenseVoice готова." : downloading ? `Загрузка модели распознавания речи… ${percent}%` : "Загрузите модель распознавания речи SenseVoice (около 230 МБ)."}
        {error ? ` ${error}` : ""}
      </span>
      {!state.modelReady && !downloading ? <button className="cm-btn cm-btn-small" onClick={() => void download()} type="button"><Download />Загрузить модель</button> : null}
      {downloading ? <Loader2 className="cm-spin" /> : null}
    </div>
  );
}

function ClaudeSettings({ status, busy, onConfigure, onAction, onVoice }: {
  status: ClaudeStatus | null;
  busy: string | null;
  onConfigure: (patch: Partial<ClaudeConfig>) => void;
  onAction: (action: ClaudeAction) => void;
  onVoice: (enabled: boolean) => void;
}) {
  if (!status) return <div className="cm-placeholder"><Loader2 className="cm-spin" /></div>;
  const config = status.config;
  const disabled = busy !== null || !status.supported;
  const text = (key: "displayName" | "email", placeholder: string, label: string, type = "text") => (
    <Field label={label}>
      <input
        defaultValue={config[key] ?? ""}
        disabled={disabled}
        key={config[key] ?? ""}
        onBlur={(event) => { if (event.currentTarget.value !== (config[key] ?? "")) onConfigure({ [key]: event.currentTarget.value }); }}
        onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
        placeholder={placeholder}
        type={type}
      />
    </Field>
  );
  return (
    <div className="cm-settings">
      <PageHead hint="Интерфейс, голосовой ввод и сеансы Claude Desktop. Настройки действуют для всех провайдеров." title="Настройки Claude" />
      <section className="cm-card">
        <Field
          hint={config.threePMode
            ? "Интерфейс из установленного Claude. Запросы к моделям идут через локальный шлюз. Возможности аккаунта ограничены, сертификат не требуется."
            : "Сохранённая версия интерфейса claude.ai с поддержкой русской локали."}
          label="Интерфейс"
        >
          <select disabled={disabled} onChange={(event) => onConfigure({ threePMode: event.currentTarget.value === "local" })} value={config.threePMode ? "local" : "recorded"}>
            <option value="recorded">Сохранённая версия (по умолчанию)</option>
            <option value="local">Встроенный интерфейс (режим стороннего провайдера)</option>
          </select>
        </Field>
        {!config.threePMode && (status.templates?.length ?? 0) > 1 ? (
          <Field hint="Выберите сборку claude.ai. При сбоях можно переключиться на предыдущую. Ресурсы выбранной сборки загружаются с сервера Anthropic." label="Версия">
            <select
              disabled={disabled}
              onChange={(event) => onConfigure({ template: event.currentTarget.value })}
              value={status.templates?.some((template) => template.build === config.template) ? config.template : ""}
            >
              <option value="">Последняя ({templateLabel(status.templates![0])})</option>
              {status.templates!.map((template) => <option key={template.build} value={template.build}>{templateLabel(template)}</option>)}
            </select>
          </Field>
        ) : null}
        {config.threePMode ? null : (
          <Toggle checked={config.hubHome ?? true} detail="Чат и Cowork используют общее поле ввода. Выключите настройку, чтобы вернуть переключатель классической главной страницы." disabled={disabled} label="Общая главная страница (эксперимент)" onChange={(next) => onConfigure({ hubHome: next })} />
        )}
        <Toggle
          checked={config.localization}
          detail={config.threePMode ? "Во встроенном интерфейсе доступны языки из установленного Claude. Язык системных меню определяется ОС." : undefined}
          disabled={disabled || config.threePMode}
          label="Русский язык интерфейса"
          onChange={(next) => onConfigure({ localization: next })}
        />
        <Toggle
          checked={config.voiceInput}
          detail={config.threePMode
            ? "Во встроенном интерфейсе голосовой ввод требует единого входа (SSO) шлюза Claude."
            : "Микрофон в Claude распознаёт речь локально с помощью SenseVoice. Для применения перезапустите Claude."}
          disabled={disabled || config.threePMode}
          label="Голосовой ввод"
          onChange={onVoice}
        />
        {config.voiceInput && !config.threePMode && !status.dictationReady ? <VoiceModel onReady={() => onAction("prepare")} /> : null}
        <Toggle
          checked={config.importCliSessions ?? true}
          detail="Перед запуском Claude добавляет сеансы командной строки на боковую панель. Удалённые и уже добавленные сеансы пропускаются."
          disabled={disabled}
          label="Показывать сеансы командной строки"
          onChange={(next) => onConfigure({ importCliSessions: next })}
        />
      </section>

      <details className="cm-more">
        <summary>Сеансы</summary>
        <Toggle
          checked={config.codeShareHome ?? true}
          detail="При включении вкладка Code делит сеансы, MCP и плагины с командной строкой. Адрес из ~/.claude/settings.json имеет приоритет. При выключении используется отдельная папка и выбранный здесь провайдер."
          disabled={disabled}
          label="Использовать общую папку ~/.claude"
          onChange={(next) => onConfigure({ codeShareHome: next })}
        />
        <Toggle checked={config.sessionSync === true} detail="Синхронизировать сеансы Code между режимами перед запуском" disabled={disabled} label="Синхронизация сеансов стороннего режима" onChange={(next) => onConfigure({ sessionSync: next })} />
        <div className="cm-row-actions">
          <button className="cm-btn cm-btn-small" disabled={disabled || status.claudeRunning} onClick={() => onAction("sync_sessions")} type="button">Синхронизировать</button>
        </div>
      </details>

      <details className="cm-more">
        <summary>Отображение аккаунта</summary>
        <p className="cm-field-hint">Данные отображаются в Claude после перезапуска.</p>
        {text("displayName", "Local User", "Имя пользователя")}
        {text("email", "local@claude.local", "Электронная почта", "email")}
        <Field label="Тариф">
          <select disabled={disabled} onChange={(event) => onConfigure({ plan: event.currentTarget.value })} value={config.plan || "ultra"}>
            {["free", "pro", "max", "ultra"].map((plan) => <option key={plan} value={plan}>{plan[0].toUpperCase() + plan.slice(1)}</option>)}
          </select>
        </Field>
      </details>

      <details className="cm-more">
        <summary>Дополнительно</summary>
        <Toggle checked={config.cowork ?? true} detail="При выключении доступность определяется настройками Claude. На Windows для Cowork нужны версия из магазина и виртуализация." disabled={disabled} label="Cowork" onChange={(next) => onConfigure({ cowork: next })} />
        {(config.cowork ?? true) && status.caMachineSupported && !status.caMachineTrusted ? (
          <div className="cm-row-actions" title="Сервис виртуальной машины Cowork работает от имени LocalSystem и читает системные корневые сертификаты.">
            <span className="cm-field-hint cm-grow">Для виртуальной машины Cowork требуется системный корневой сертификат и разрешение администратора.</span>
            <button className="cm-btn cm-btn-small" disabled={busy !== null} onClick={() => onAction("trust_machine")} type="button"><ShieldCheck />Установить системный сертификат</button>
          </div>
        ) : null}
        <Toggle checked={config.hideUnroutedModels ?? true} detail="Встроенные варианты Opus, Sonnet и другие будут заменены моделью по умолчанию." disabled={disabled} label="Показывать только модели провайдера" onChange={(next) => onConfigure({ hideUnroutedModels: next })} />
        <Toggle checked={config.computerUse} detail="На macOS для этой функции требуется работающий Spotlight." disabled={disabled} label="Управление компьютером" onChange={(next) => onConfigure({ computerUse: next })} />
        <Toggle checked={config.backgroundMode} disabled={disabled} label="Фоновый режим" onChange={(next) => onConfigure(next ? { backgroundMode: true } : { backgroundMode: false, forceBackgroundMode: false })} />
        <Toggle checked={config.forceBackgroundMode ?? false} detail="Новые версии macOS могут быть несовместимы с фоновым режимом Claude." disabled={disabled} label="Фоновый режим на новых версиях macOS" onChange={(next) => onConfigure({ forceBackgroundMode: next })} />
        <div className="cm-row-actions" title="Локальный сервис использует этот сертификат для обработки запросов Claude.">
          <span className="cm-field-hint cm-grow">Локальный сертификат: {status.caTrusted ? "доверенный" : status.caReady ? "нет доверия" : "не создан"}</span>
          {!status.caReady ? <button className="cm-btn cm-btn-small" disabled={busy !== null} onClick={() => onAction("prepare")} type="button">Создать</button> : null}
          {status.caTrusted
            ? <button className="cm-btn cm-btn-small" disabled={busy !== null} onClick={() => onAction("untrust")} type="button">Отозвать доверие</button>
            : <button className="cm-btn cm-btn-small" disabled={busy !== null} onClick={() => onAction("trust")} type="button"><ShieldCheck />Доверять</button>}
        </div>
      </details>
    </div>
  );
}
