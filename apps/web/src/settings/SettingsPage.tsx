import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { ListTree } from "lucide-react";
import type { YgdriaClient } from "@ygdria/api-client";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";
import { mobileEndpoint } from "@ygdria/contracts/mobile-endpoint";
import { APP_VERSION } from "../lib/appVersion";
import { readSettings, writeSettings, type StoredSettings, type ThemePreference, type TimeUnit } from "./settingsStore";
import { applyTheme } from "../lib/theme";
import { DataHealthCheck, useDataHealth } from "./DataHealthCheck";

export type SettingsPlatform = "desktop" | "mobile" | "web";

const settingsByPlatform = {
  desktop: { transfer: true, editSite: false, externalAccess: true },
  mobile: { transfer: false, editSite: true, externalAccess: false },
  web: { transfer: true, editSite: false, externalAccess: false },
};

export function SettingsPage({
  locale,
  onLocaleChange,
  purgingTrash,
  onPurgeTrash,
  clearingUnusedAttachments,
  onClearUnusedAttachments,
  clearingExcessRevisions,
  revisionCleanupMessage,
  onClearExcessRevisions,
  maintainingDatabase,
  onMaintainDatabase,
  databaseMaintenanceMessage,
  databaseMaintenanceMessageTarget,
  protectedSessionTimeoutMinutes,
  onProtectedSessionTimeoutChange,
  canChangeProtectedPassword = false,
  onChangeProtectedPassword,
  testingSyncConnection = false,
  syncConnectionMessage,
  onTestSyncConnection,
  canMigrateToEmptyServer = false,
  onMigrateToEmptyServer,
  canOpenFrontendConsole = false,
  onOpenFrontendConsole,
  syncRunsAutomatically = false,
  platform = "web",
  /** Desktop: the remote URL held by the main process (source of truth). */
  syncServerDisplayUrl,
  client,
}: {
  locale: Locale;
  onLocaleChange: (locale: Locale) => void;
  purgingTrash: boolean;
  onPurgeTrash: () => void;
  clearingUnusedAttachments?: boolean;
  onClearUnusedAttachments?: () => void;
  clearingExcessRevisions?: boolean;
  revisionCleanupMessage?: string;
  onClearExcessRevisions?: (limit: number) => void;
  maintainingDatabase?: boolean;
  onMaintainDatabase?: (rebuildFts?: boolean) => void;
  databaseMaintenanceMessage?: string;
  databaseMaintenanceMessageTarget?: "compact" | "fts";
  protectedSessionTimeoutMinutes?: number;
  onProtectedSessionTimeoutChange?: (minutes: number) => void;
  canChangeProtectedPassword?: boolean;
  onChangeProtectedPassword?: () => void;
  testingSyncConnection?: boolean;
  syncConnectionMessage?: string;
  onTestSyncConnection?: (url: string, timeoutSeconds: number) => void;
  canMigrateToEmptyServer?: boolean;
  onMigrateToEmptyServer?: () => void;
  canOpenFrontendConsole?: boolean;
  onOpenFrontendConsole?: () => void;
  syncRunsAutomatically?: boolean;
  platform?: SettingsPlatform;
  /** Desktop only: the sync server address tracked by the Electron main
   * process. When provided it is displayed read-only instead of the editable
   * settings value, because the main process owns the desktop connection. */
  syncServerDisplayUrl?: string | null;
  /** True when this is the desktop app's local ETAPI server. */
  client: YgdriaClient;
}) {
  // `syncServerUrl` used to be initialized exclusively from localStorage, so
  // the settings page could show a stale address even after the client had
  // connected to another server. The active client's endpoint is authoritative.
  const activeServerUrl = displayServerUrl(client.getServerUrl());
  const health = useDataHealth(client);
  // On the desktop the main process owns the remote URL; never fold the local
  // loopback endpoint into the stored settings as if it were the sync server.
  const {transfer, editSite: canEditSyncServerUrl, externalAccess} = settingsByPlatform[platform];
  const desktopManaged = platform === "desktop";
  const [settings, setSettings] = useState<StoredSettings>(() => {
    const saved = readSettings();
    return !desktopManaged && activeServerUrl ? { ...saved, syncServerUrl: activeServerUrl } : saved;
  });
  const [retentionError, setRetentionError] = useState<string>();
  const [policyClient, setPolicyClient] = useState<YgdriaClient>();
  const policyReady = policyClient === client;
  const retentionWrite = useRef(Promise.resolve());
  useEffect(() => {
    let cancelled = false;
    setPolicyClient(undefined);
    void client.retentionPolicy().then((policy) => {
      if (cancelled) return;
      setPolicyClient(client);
      setRetentionError(undefined);
      setSettings((current) => ({
        ...current,
        revisionLimit: policy.revisionLimit,
        trashRetentionDays: policy.trashRetentionMs / 86_400_000,
        trashRetentionUnit: "days",
      }));
    }).catch((error: unknown) => { if (!cancelled) setRetentionError(String(error)); });
    return () => { cancelled = true; };
  }, [client]);
  const [addressDraft, setAddressDraft] = useState<string>();
  const [addressError, setAddressError] = useState(false);
  const syncUrlEditingRef = useRef(false);
  useEffect(() => {
    if (desktopManaged || !activeServerUrl || syncUrlEditingRef.current) return;
    setSettings((current) => {
      if (current.syncServerUrl === activeServerUrl) return current;
      const updated = { ...current, syncServerUrl: activeServerUrl };
      writeSettings(updated);
      return updated;
    });
  }, [activeServerUrl, desktopManaged]);
  // What the UI shows and what "test connection" probes: the editable stored
  // value on mobile, otherwise the address the current connection actually uses.
  const displayedSyncServerUrl = canEditSyncServerUrl
    ? addressDraft ?? settings.syncServerUrl
    : desktopManaged
      ? syncServerDisplayUrl ?? ""
      : activeServerUrl;
  const updateSettings = (next: Partial<StoredSettings>) => {
    const updated = { ...settings, ...next };
    setSettings(updated);
    writeSettings(updated);
    const duration = { seconds: 1_000, minutes: 60_000, hours: 3_600_000, days: 86_400_000 };
    if (["revisionLimit", "trashRetentionDays", "trashRetentionUnit"].some((key) => key in next)) {
      if (!policyReady) return;
      const policy = { revisionLimit: updated.revisionLimit,
        trashRetentionMs: Math.round(updated.trashRetentionDays * duration[updated.trashRetentionUnit]),
      };
      retentionWrite.current = retentionWrite.current.then(() => client.setRetentionPolicy(policy))
        .then(() => setRetentionError(undefined)).catch((error: unknown) => setRetentionError(String(error)));
    }
  };
  const reconnectMobileEndpoint = () => {
    if (!canEditSyncServerUrl || addressDraft === undefined) return;
    const url = mobileEndpoint(addressDraft);
    if (!url) {
      setAddressError(true);
      return;
    }
    setAddressDraft(undefined);
    setAddressError(false);
    if (url !== activeServerUrl) {
      updateSettings({ syncServerUrl: url });
      window.location.reload();
    }
  };
  const numberInput = (key: keyof StoredSettings) => (event: ChangeEvent<HTMLInputElement>) =>
    updateSettings({ [key]: Number(event.target.value) } as Partial<StoredSettings>);

  return <article className="settings-page">
      <h1>{t(locale, "settingsTitle")}</h1>
      {retentionError && <p className="settings-alert" role="alert">{retentionError}</p>}
      <h2 id="settings-general" className="settings-category">{t(locale, "settingsGeneral")}</h2>
      <section id="settings-language" className="settings-section">
        <h3>{t(locale, "settingsLanguage")}</h3>
        <div className="settings-card"><div className="settings-row">
          <div><p>{t(locale, "settingsLanguageHint")}</p></div>
          <select className="settings-select" aria-label={t(locale, "settingsLanguage")} value={settings.locale} onChange={(event) => {
            const nextLocale = event.target.value as Locale;
            updateSettings({ locale: nextLocale });
            onLocaleChange(nextLocale);
          }}>
            <option value="zh-CN">简体中文</option><option value="en">English</option>
          </select>
        </div></div>
      </section>
      <section id="settings-about" className="settings-section">
        <h3>{t(locale, "about")}</h3>
        <div className="settings-card"><div className="settings-row">
          <div><strong>{t(locale, "appVersion")}</strong><p>{t(locale, "appVersionHint")}</p></div>
          <output className="settings-version">v{APP_VERSION}</output>
        </div></div>
      </section>
      <section id="settings-appearance" className="settings-section">
        <h3>{t(locale, "settingsAppearance")}</h3>
        <div className="settings-card"><div className="settings-row">
          <div><strong>{t(locale, "theme")}</strong><p>{t(locale, "themeHint")}</p></div>
          <select
            className="settings-select"
            aria-label={t(locale, "theme")}
            value={settings.theme}
            onChange={(event) => {
              const next = event.target.value as ThemePreference;
              updateSettings({ theme: next });
              applyTheme();
            }}
          >
            <option value="light">{t(locale, "themeLight")}</option>
            <option value="dark">{t(locale, "themeDark")}</option>
            <option value="system">{t(locale, "themeSystem")}</option>
          </select>
        </div></div>
        <div className="settings-card">
          <label className="settings-row settings-row-toggle">
            <span><strong>{t(locale, "doubleClickEdit")}</strong><p>{t(locale, "doubleClickEditHint")}</p></span>
            <input type="checkbox" checked={settings.doubleClickEdit}
              onChange={(event) => updateSettings({ doubleClickEdit: event.target.checked })} />
          </label>
        </div>
      </section>
      <h2 id="settings-connection" className="settings-category">{t(locale, "settingsConnection")}</h2>
      <SettingsSection id="settings-sync" title={t(locale, "syncServer")} hint={t(locale, "syncServerHint")} rows={[
        <SettingsTextRow key="sync-server-url" title={t(locale, "syncServerUrl")} description={canEditSyncServerUrl ? t(locale, "syncServerUrlHint") : t(locale, "syncServerUrlReadonly")} value={displayedSyncServerUrl} placeholder="https://notes.example.com" readOnly={!canEditSyncServerUrl} onChange={canEditSyncServerUrl ? (value) => { setAddressDraft(value); setAddressError(false); } : undefined} onBlur={canEditSyncServerUrl ? reconnectMobileEndpoint : undefined} onFocusChange={(focused) => { syncUrlEditingRef.current = focused; }} />,
        addressError && <p key="address-error" className="settings-alert" role="alert">{t(locale, "mobileOnlyHttps")}</p>,
        <SettingsNumberRow key="sync-timeout" title={t(locale, "syncConnectionTimeout")} value={settings.syncConnectionTimeoutSeconds} min={1} unit={t(locale, "seconds")} onChange={(event) => updateSettings({ syncConnectionTimeoutSeconds: Math.max(1, Math.floor(Number(event.target.value)) || 1) })} />,
        !desktopManaged && client && (
          <PairDeviceRow key="pair-device" client={client} locale={locale} />
        ),
        <SettingsActionRow key="sync-test" title={t(locale, "testConnection")} description={t(locale, "testConnectionHint")} action={t(locale, "testConnection")} disabled={!displayedSyncServerUrl.trim() || testingSyncConnection} onClick={() => onTestSyncConnection?.(displayedSyncServerUrl, settings.syncConnectionTimeoutSeconds)} status={syncConnectionMessage} />,
        ...(canMigrateToEmptyServer ? [<SettingsActionRow key="sync-migrate-empty" title={t(locale, "migrateLocalVault")} description={t(locale, "migrateLocalVaultDesc")} action={t(locale, "migrateToEmptyServer")} onClick={onMigrateToEmptyServer} />] : []),
        ...(canOpenFrontendConsole ? [<SettingsActionRow key="open-frontend-console" title={t(locale, "openFrontendConsole")} description={t(locale, "openFrontendConsoleDesc")} action={t(locale, "openConsole")} onClick={onOpenFrontendConsole} />] : []),
        ...(syncRunsAutomatically ? [<div key="sync-auto-hint" className="settings-row settings-info"><p>{t(locale, "syncAutoHint")}</p></div>] : []),
      ]} />
      <h2 id="settings-data" className="settings-category">{t(locale, "settingsData")}</h2>
      {transfer && <section id="settings-transfer" className="settings-section">
        <h3>{t(locale, "importExport")}</h3>
        <div className="settings-card"><div className="settings-row">
          <div><strong>{t(locale, "transferFormat")}</strong><p>{t(locale, "transferFormatHint")}</p></div>
          <select className="settings-select" aria-label={t(locale, "transferFormat")} value={settings.transferFormat} onChange={(event) => updateSettings({ transferFormat: event.target.value as StoredSettings["transferFormat"] })}>
            <option value="markdown">Markdown</option><option value="html">HTML</option><option value="json">JSON</option>
          </select>
        </div></div>
      </section>}
      <SettingsSection id="settings-trash" title={t(locale, "deletedNotes")} hint={t(locale, "deletedNotesHint")} rows={[
        <SettingsNumberRow key="trash-retention" disabled={!policyReady} title={t(locale, "clearAfter")} value={settings.trashRetentionDays} unit={settings.trashRetentionUnit} onChange={numberInput("trashRetentionDays")} onUnitChange={(unit) => updateSettings({ trashRetentionUnit: unit })} locale={locale} />,
        <SettingsActionRow key="trash-clean" title={t(locale, "clearDeletedNotes")} action={t(locale, "clearNow")} disabled={purgingTrash} onClick={onPurgeTrash} />,
      ]} />
      <SettingsSection id="settings-attachments" title={t(locale, "unusedAttachments")} hint={t(locale, "unusedAttachmentsHint")} rows={[
        <SettingsActionRow key="attachment-clean" title={t(locale, "clearUnusedAttachments")} action={t(locale, "clearNow")} disabled={clearingUnusedAttachments} onClick={onClearUnusedAttachments} />,
      ]} />
      <SettingsSection id="settings-revisions" title={t(locale, "noteRevisions")} rows={[
        <SettingsNumberRow key="revision-interval" title={t(locale, "snapshotInterval")} description={t(locale, "snapshotIntervalHint")} value={settings.revisionIntervalMinutes} unit={settings.revisionIntervalUnit} onChange={numberInput("revisionIntervalMinutes")} onUnitChange={(unit) => updateSettings({ revisionIntervalUnit: unit })} locale={locale} />,
        <SettingsNumberRow key="revision-limit" disabled={!policyReady} title={t(locale, "revisionLimit")} description={t(locale, "revisionLimitHint")} value={settings.revisionLimit} unit={t(locale, "notes")} onChange={numberInput("revisionLimit")} />,
        <SettingsActionRow key="revision-clean" title={t(locale, "clearExcessRevisions")} action={t(locale, "clearNow")} disabled={!policyReady || clearingExcessRevisions || !Number.isInteger(settings.revisionLimit) || settings.revisionLimit < 0} onClick={() => onClearExcessRevisions?.(settings.revisionLimit)} status={revisionCleanupMessage} />,
      ]} />
      <DataHealthCheck locale={locale} health={health} maintaining={maintainingDatabase} />
      <SettingsSection id="settings-database" title={t(locale, "databaseMaintenance")} hint={t(locale, "databaseMaintenanceHint")} rows={[
        <SettingsActionRow key="database-maintenance" title={t(locale, "compactDatabase")} action={t(locale, "compactDatabase")} disabled={maintainingDatabase || health.busy} onClick={() => onMaintainDatabase?.(false)} status={databaseMaintenanceMessageTarget === "compact" ? databaseMaintenanceMessage : undefined} />,
        <SettingsActionRow key="search-index-rebuild" title={t(locale, "rebuildSearchIndex")} description={t(locale, "rebuildSearchIndexHint")} action={t(locale, "rebuildSearchIndex")} disabled={maintainingDatabase || health.busy} onClick={() => onMaintainDatabase?.(true)} status={databaseMaintenanceMessageTarget === "fts" ? databaseMaintenanceMessage : undefined} />,
      ]} />
      <h2 id="settings-security" className="settings-category">{t(locale, "settingsSecurityAndAi")}</h2>
      <SettingsSection id="settings-protected" title={t(locale, "protectedSession")} hint={t(locale, "protectedSessionHint")} rows={[
        <SettingsActionRow key="protected-password" title={t(locale, "changeProtectedPassword")} description={t(locale, syncServerDisplayUrl ? "changePasswordOnSite" : "changeProtectedPasswordHint")} action={t(locale, "changeProtectedPassword")} disabled={!canChangeProtectedPassword} onClick={onChangeProtectedPassword} />,
        <SettingsNumberRow key="protected-timeout" title={t(locale, "protectedSessionTimeout")} value={protectedSessionTimeoutMinutes ?? 10} min={1} unit={t(locale, "minutes")} onChange={(event) => onProtectedSessionTimeoutChange?.(Number(event.target.value))} />,
      ]} />
      {externalAccess && <EtapiAccessSettings locale={locale} client={client} />}
    </article>;
}

function SettingsSection({ id, title, hint, rows }: { id?: string; title: string; hint?: string; rows: ReactNode[] }) {
  return <section id={id} className="settings-section"><h3>{title}</h3><div className="settings-card">{hint && <p className="settings-intro">{hint}</p>}{rows}</div></section>;
}

export function SettingsOutline({ locale, platform }: { locale: Locale; platform: SettingsPlatform }) {
  const { transfer: allowTransfer, externalAccess: desktop } = settingsByPlatform[platform];
  const groups = [
    ["settings-general", t(locale, "settingsGeneral"), [["settings-language", t(locale, "settingsLanguage")], ["settings-appearance", t(locale, "settingsAppearance")], ["settings-about", t(locale, "about")]]],
    ["settings-connection", t(locale, "settingsConnection"), [["settings-sync", t(locale, "syncServer")]]],
    ["settings-data", t(locale, "settingsData"), [...(allowTransfer ? [["settings-transfer", t(locale, "importExport")] as const] : []), ["settings-trash", t(locale, "deletedNotes")], ["settings-attachments", t(locale, "unusedAttachments")], ["settings-revisions", t(locale, "noteRevisions")], ["settings-health", t(locale, "dataHealth")], ["settings-database", t(locale, "databaseMaintenance")]]],
    ["settings-security", t(locale, "settingsSecurityAndAi"), [["settings-protected", t(locale, "protectedSession")], ...(desktop ? [["settings-etapi", t(locale, "etapiAccess")] as const] : [])]],
  ] as const;
  const scrollTo = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ behavior: "instant", block: "start" });
  };
  return <aside className="note-inspector settings-outline" aria-label={t(locale, "onThisPage")}><div className="inspector-heading"><ListTree size={16} /> {t(locale, "onThisPage")}</div><ul className="outline-list">{groups.map(([id, label, sections]) => <li key={id}><button className="settings-outline-group" type="button" onClick={() => scrollTo(id)}>{label}</button><ul>{sections.map(([sectionId, sectionLabel]) => <li key={sectionId}><button type="button" onClick={() => scrollTo(sectionId)}>{sectionLabel}</button></li>)}</ul></li>)}</ul></aside>;
}

function displayServerUrl(baseUrl: string): string {
  const value = baseUrl.trim();
  if (value) return value.replace(/\/$/, "");
  // Same-origin browser deployments use an empty base URL in the API client.
  return typeof window === "undefined" ? "" : window.location.origin;
}

function EtapiAccessSettings({ locale, client }: { locale: Locale; client: YgdriaClient }) {
  const [enabled, setEnabled] = useState<boolean>();
  const [message, setMessage] = useState<string>();
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    setEnabled(undefined);
    setMessage(undefined);
    void client.getEtapiAccess().then((state) => {
      if (active) setEnabled(state.enabled);
    }).catch((error: unknown) => {
      if (active) setMessage(error instanceof Error ? error.message : String(error));
    });
    return () => { active = false; };
  }, [client]);

  const toggle = async () => {
    if (enabled === undefined || saving) return;
    setSaving(true);
    try {
      const state = await client.setEtapiAccess(!enabled);
      setEnabled(state.enabled);
      setMessage(undefined);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally { setSaving(false); }
  };

  return <section id="settings-etapi" className="settings-section">
    <h3>{t(locale, "etapiAccess")}</h3>
    <div className="settings-card">
      <div className="settings-row">
        <div><strong>{t(locale, "etapiAccessEnabled")}</strong><p>{t(locale, "etapiAccessHint")}</p>{message && <p className="settings-status" role="status">{message}</p>}</div>
        <button type="button" role="switch" className="settings-switch" aria-label={t(locale, "etapiAccessEnabled")} aria-checked={enabled ?? false} disabled={saving || enabled === undefined} onClick={() => void toggle()} />
      </div>
    </div>
  </section>;
}

function SettingsNumberRow({ disabled, title, description, value, min, unit, onChange, onUnitChange, locale }: {
  disabled?: boolean;
  title: string; description?: string; value: number; unit: TimeUnit | string;
  min?: number;
  onChange: (event: ChangeEvent<HTMLInputElement>) => void; onUnitChange?: (unit: TimeUnit) => void; locale?: Locale;
}) {
  return <div className="settings-row"><div><strong>{title}</strong>{description && <p>{description}</p>}</div><div className="settings-number-control">
    <input disabled={disabled} type="number" aria-label={title} min={min} value={value} onChange={onChange} />
    {onUnitChange && locale ? <select disabled={disabled} aria-label={title} value={unit} onChange={(event) => onUnitChange(event.target.value as TimeUnit)}>
      <option value="seconds">{t(locale, "seconds")}</option><option value="minutes">{t(locale, "minutes")}</option><option value="hours">{t(locale, "hours")}</option><option value="days">{t(locale, "days")}</option>
    </select> : <span>{unit}</span>}
  </div></div>;
}

function PairDeviceRow({ client, locale }: { client: YgdriaClient; locale: Locale }) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [pairing, setPairing] = useState<{ pairingToken: string; expiresAt: number }>();
  useEffect(() => {
    if (!pairing) return;
    const timer = window.setTimeout(() => setPairing(undefined), Math.max(0, pairing.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pairing]);
  const issue = async () => {
    setPending(true);
    setFailed(false);
    try {
      setPairing(await client.createPairingToken());
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  };
  return <div>
    <SettingsActionRow title={t(locale, "pairDevice")} description={t(locale, "pairingDescription")}
      action={t(locale, "issuePairingToken")} disabled={pending || !!pairing} onClick={() => void issue()} />
    {pairing && <output className="pairing-token">{pairing.pairingToken}</output>}
    {failed && <p className="settings-alert" role="alert">{t(locale, "issuePairingFailed")}</p>}
  </div>;
}

function SettingsTextRow({ title, description, value, placeholder, onChange, onBlur, onFocus, onFocusChange, readOnly = false }: { title: string; description: string; value: string; placeholder: string; onChange?: (value: string) => void; onBlur?: () => void; onFocus?: () => void; onFocusChange?: (focused: boolean) => void; readOnly?: boolean }) {
  return <div className="settings-row"><div><strong>{title}</strong><p>{description}</p></div><input className="settings-text-control" aria-label={title} type="url" inputMode="url" value={value} placeholder={placeholder} readOnly={readOnly} onChange={(event) => onChange?.(event.target.value)} onBlur={() => { onBlur?.(); onFocusChange?.(false); }} onFocus={() => { onFocus?.(); onFocusChange?.(true); }} /></div>;
}

function SettingsActionRow({ title, description, action, disabled = false, onClick, status }: {
  title: string; description?: string; action: string; disabled?: boolean; onClick?: () => void; status?: string;
}) {
  return <div className="settings-row"><div><strong>{title}</strong>{description && <p>{description}</p>}{status && <p className="settings-status" role="status">{status}</p>}</div><button type="button" className="settings-action" disabled={disabled} onClick={onClick}>{action}</button></div>;
}
