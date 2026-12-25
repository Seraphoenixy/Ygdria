// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DeviceAccessGate } from "./DeviceAccessGate";
import { mobileEndpoint } from "@ygdria/contracts/mobile-endpoint";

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
