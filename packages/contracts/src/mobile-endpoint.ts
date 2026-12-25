/** 移动端配置、启动和重连共用同一站点标识，路径前缀属于站点。 */
export function mobileEndpoint(value?: string | null): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password) return;
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return;
  }
}
