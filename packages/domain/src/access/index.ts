export function isSensitiveSettingKey(key: string): boolean {
  return (
    key.startsWith("auth_") ||
    key.startsWith("protected_session_") ||
    key.startsWith("server_access_password_")
  );
}

export function deviceExpired(lastActiveAt: number | null, time: number, lifetime: number) {
  return time - (lastActiveAt ?? 0) > lifetime;
}
