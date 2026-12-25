// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DeviceAccessGate } from "./DeviceAccessGate";
import { mobileEndpoint } from "@ygdria/contracts/mobile-endpoint";

// REQ-096、REQ-099
it("移动站点只接受有效的 HTTPS 地址并保留站点路径", () => {
  expect(mobileEndpoint(" https://EXAMPLE.com/vault/?a=1#section ")).toBe(
    "https://example.com/vault",
  );
  for (const address of [
    "",
    "http://example.com",
    "file:///tmp",
    "https://",
    "https://u:p@example.com",
  ])
    expect(mobileEndpoint(address)).toBeUndefined();
});

// REQ-096
it("令牌过期后可重新配对，令牌不提交到主密码登录入口", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onSubmit = vi.fn();
  const onPair = vi.fn().mockRejectedValueOnce(new Error("expired")).mockResolvedValue(undefined);
  try {
    await act(async () =>
      root.render(
        <DeviceAccessGate initializing={false} locale="en" onSubmit={onSubmit} onPair={onPair} />,
      ),
    );
    const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () =>
      host.querySelectorAll<HTMLButtonElement>(".device-access-choice button")[1].click(),
    );
    const input = host.querySelector<HTMLInputElement>('input[type="password"]')!;
    const send = async (token: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          token,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => submit.click());
    };
    await send("expired");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Pairing failed");
    expect(input.value).toBe("");
    await send(" valid ");
    expect(onPair).toHaveBeenLastCalledWith("valid", expect.any(String));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

// REQ-121、REQ-158、REQ-163
it("登录表单校验设备名称和密码边界，认证失败显示当前语言提示", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onSubmit = vi.fn().mockRejectedValue(new Error("Authentication failed"));
  try {
    await act(async () =>
      root.render(<DeviceAccessGate initializing={false} locale="zh-CN" onSubmit={onSubmit} />),
    );
    const label = host.querySelector<HTMLInputElement>("input:not([type=password])")!;
    const password = host.querySelector<HTMLInputElement>("input[type=password]")!;
    const submit = host.querySelector<HTMLButtonElement>("button[type=submit]")!;
    const type = (input: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    for (const [size, length, allowed] of [
      [0, 8, false], [81, 8, false], [1, 7, false], [1, 65, false],
      [80, 64, true], [1, 8, true],
    ] as const) {
      await act(async () => {
        type(label, "a".repeat(size));
        type(password, "x".repeat(length));
      });
      expect(submit.disabled).toBe(!allowed);
    }
    await act(async () => submit.click());
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith("xxxxxxxx", "a");
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/\p{Script=Han}/u);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
