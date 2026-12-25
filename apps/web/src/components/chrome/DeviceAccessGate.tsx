import { useState, type FormEvent } from "react";
import { Capacitor } from "@capacitor/core";
import { LockKeyhole } from "lucide-react";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";

export function DeviceAccessGate({
  initializing,
  onSubmit,
  onPair,
  onConnectExisting,
  migrationToEmptyServer = false,
  remoteRequiresHttps = false,
  onCheckClientMigration,
  locale,
}: {
  initializing: boolean;
  onPair?: (token: string, label: string) => Promise<void>;
  onSubmit: (password: string, label: string) => Promise<void>;
  onConnectExisting?: (serverUrl: string, password: string, label: string) => Promise<void>;
  /** Desktop migration: initialize an empty HTTPS server from local data. */
  migrationToEmptyServer?: boolean;
  /** Desktop remote connections must never use an unencrypted origin. */
  remoteRequiresHttps?: boolean;
  /** Empty standalone server waits for a desktop client to migrate into it. */
  onCheckClientMigration?: () => Promise<void>;
  locale: Locale;
}) {
  const [setupMode, setSetupMode] = useState<"new" | "existing">("new");
  const [serverUrl, setServerUrl] = useState("");
  const [useToken, setUseToken] = useState(false);
  const [token, setToken] = useState("");
  const pairing = !initializing && useToken && !!onPair;
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  // On a native build this is a device, not a browser; the label is persisted
  // server-side and later shown in the device list, so "Current browser" was
  // both wrong and confusing there.
  const [label, setLabel] = useState(() =>
    t(locale, Capacitor.isNativePlatform() ? "deviceLabelDevice" : "deviceLabelBrowser"),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const validPassword = password.length >= 8 && password.length <= 64;
  const connecting = initializing && setupMode === "existing";
  const waitingForClientMigration =
    connecting && Boolean(onCheckClientMigration) && !migrationToEmptyServer;
  const validServerUrl =
    migrationToEmptyServer || remoteRequiresHttps
      ? /^https:\/\/.+/.test(serverUrl.trim())
      : /^https?:\/\/.+/.test(serverUrl.trim());
  const valid =
    waitingForClientMigration ||
    (label.trim().length > 0 &&
      label.trim().length <= 80 &&
      (pairing
        ? !!token.trim()
        : validPassword &&
          (!initializing || connecting || password === confirm) &&
          (!connecting || validServerUrl)));

  const title = initializing
    ? connecting
      ? waitingForClientMigration
        ? t(locale, "deviceAccessConnectClient")
        : migrationToEmptyServer
          ? t(locale, "deviceAccessMigrateEmpty")
          : t(locale, "deviceAccessConnectExisting")
      : t(locale, "deviceAccessInitialize")
    : t(locale, "deviceAccessLogin");
  const description = pairing
    ? t(locale, "pairingInstructions")
    : initializing
      ? connecting
        ? waitingForClientMigration
          ? t(locale, "deviceAccessDescConnectClient")
          : migrationToEmptyServer
            ? t(locale, "deviceAccessDescMigrateEmpty")
            : t(locale, "deviceAccessDescConnect")
        : t(locale, "deviceAccessDescInit")
      : t(locale, "deviceAccessDescLogin");

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid || submitting) return;
    setSubmitting(true);
    setError(undefined);
    void (
      pairing
        ? onPair(token.trim(), label.trim())
        : waitingForClientMigration
          ? onCheckClientMigration!()
          : connecting
            ? onConnectExisting!(serverUrl.trim().replace(/\/$/, ""), password, label.trim())
            : onSubmit(password, label.trim())
    )
      .catch((reason: unknown) => {
        if (pairing) {
          setToken("");
          setError(t(locale, "pairingFailed"));
          return;
        }
        const message = reason instanceof Error ? reason.message : "";
        // The server's SRP failure arrives in English; keep the visible
        // message localized rather than leaking the adapter wording.
        setError(
          /authentication failed|invalid credentials/i.test(message) || !message
            ? t(locale, "deviceAccessAuthFailed")
            : message,
        );
      })
      .finally(() => setSubmitting(false));
  };

  return (
    <main className="device-access-shell">
      <section className="device-access-card" aria-labelledby="device-access-title">
        <form onSubmit={handleSubmit}>
          <div className="device-access-icon">
            <LockKeyhole size={25} />
          </div>
          <div>
            <h1 id="device-access-title">{title}</h1>
            <p>{description}</p>
          </div>
          {onPair && !initializing && (
            <div
              className="device-access-choice"
              role="group"
              aria-label={t(locale, "loginMethod")}
            >
              {[false, true].map((usePairing) => (
                <button
                  key={String(usePairing)}
                  type="button"
                  disabled={submitting}
                  className={usePairing === pairing ? "active" : ""}
                  aria-pressed={usePairing === pairing}
                  onClick={() => {
                    setUseToken(usePairing);
                    setToken("");
                    setPassword("");
                    setError(undefined);
                  }}
                >
                  {t(locale, usePairing ? "pairingToken" : "deviceAccessPassword")}
                </button>
              ))}
            </div>
          )}
          {initializing && (onConnectExisting || onCheckClientMigration) && (
            <div
              className="device-access-choice"
              role="group"
              aria-label={t(locale, "deviceAccessChoiceLabel")}
            >
              <button
                type="button"
                className={setupMode === "new" ? "active" : ""}
                onClick={() => {
                  setSetupMode("new");
                  setError(undefined);
                }}
              >
                {t(locale, "deviceAccessNewVault")}
              </button>
              <button
                type="button"
                className={setupMode === "existing" ? "active" : ""}
                onClick={() => {
                  setSetupMode("existing");
                  setError(undefined);
                }}
              >
                {waitingForClientMigration
                  ? t(locale, "deviceAccessConnectClient")
                  : migrationToEmptyServer
                    ? t(locale, "deviceAccessMigrateEmpty")
                    : t(locale, "deviceAccessConnectServer")}
              </button>
            </div>
          )}
          {connecting && !waitingForClientMigration && (
            <label>
              <span>
                {migrationToEmptyServer
                  ? t(locale, "deviceAccessEmptyServerLabel")
                  : remoteRequiresHttps
                    ? t(locale, "deviceAccessServerLabelHttps")
                    : t(locale, "deviceAccessServerLabel")}
              </span>
              <input
                type="url"
                value={serverUrl}
                placeholder="https://notes.example.com"
                onChange={(event) => {
                  setServerUrl(event.target.value);
                  setError(undefined);
                }}
              />
            </label>
          )}
          {!waitingForClientMigration && (
            <label>
              <span>{t(locale, "deviceAccessDeviceName")}</span>
              <input
                value={label}
                maxLength={80}
                onChange={(event) => setLabel(event.target.value)}
              />
            </label>
          )}
          {pairing && (
            <label>
              <span>{t(locale, "pairingToken")}</span>
              <input
                type="password"
                autoComplete="off"
                value={token}
                onChange={(event) => {
                  setToken(event.target.value);
                  setError(undefined);
                }}
              />
            </label>
          )}
          {!waitingForClientMigration && !pairing && (
            <label>
              <span>
                {connecting
                  ? migrationToEmptyServer
                    ? t(locale, "deviceAccessPasswordDesktop")
                    : t(locale, "deviceAccessPasswordConnect")
                  : initializing
                    ? t(locale, "deviceAccessPasswordNew")
                    : t(locale, "deviceAccessPassword")}
              </span>
              <input
                autoFocus={!Capacitor.isNativePlatform()}
                autoComplete={initializing && !connecting ? "new-password" : "current-password"}
                enterKeyHint={initializing && !connecting ? "next" : "go"}
                type="password"
                minLength={8}
                maxLength={64}
                value={password}
                placeholder={t(locale, "passwordPlaceholder")}
                onChange={(event) => {
                  setPassword(event.target.value);
                  setError(undefined);
                }}
              />
            </label>
          )}
          {initializing && !connecting && !waitingForClientMigration && (
            <label>
              <span>{t(locale, "deviceAccessConfirmPassword")}</span>
              <input
                type="password"
                maxLength={64}
                value={confirm}
                onChange={(event) => {
                  setConfirm(event.target.value);
                  setError(undefined);
                }}
              />
            </label>
          )}
          {error && (
            <p className="device-access-error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" disabled={!valid || submitting}>
            {submitting
              ? t(locale, "processing")
              : pairing
                ? t(locale, "pairDevice")
                : waitingForClientMigration
                  ? t(locale, "deviceAccessSubmitRecheck")
                  : connecting
                    ? migrationToEmptyServer
                      ? t(locale, "deviceAccessSubmitMigrate")
                      : t(locale, "deviceAccessSubmitConnect")
                    : initializing
                      ? t(locale, "deviceAccessSubmitInit")
                      : t(locale, "deviceAccessSubmitLogin")}
          </button>
        </form>
      </section>
    </main>
  );
}
