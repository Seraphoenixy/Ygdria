import { Capacitor } from "@capacitor/core";
import { App } from "@capacitor/app";
import { StatusBar, Style } from "@capacitor/status-bar";
import { Keyboard, KeyboardResize } from "@capacitor/keyboard";
import { SplashScreen } from "@capacitor/splash-screen";
import { Haptics, ImpactStyle } from "@capacitor/haptics";

let initialized = false;

/** CSS minification can shorten RGB hex values. Capacitor accepts full RGB or RGBA. */
export function statusBarColor(value: string) {
  const token = value.trim();
  return /^#[0-9a-f]{3,4}$/i.test(token)
    ? "#" + [...token.slice(1)].map((digit) => digit + digit).join("")
    : token;
}

function isNative(): boolean {
  return Capacitor.isNativePlatform();
}

/** Light haptic feedback. Safe to call on any platform (no-op on web). */
export function haptic(): void {
  if (!isNative()) return;
  try {
    void Haptics.impact({ style: ImpactStyle.Light });
  } catch {
    /* plugin not available */
  }
}

/**
 * Apply Capacitor-native UX tweaks once React has mounted. The web/desktop
 * bundles import this module but `initCapacitor` early-returns off-device, so
 * the SPA keeps working unchanged in a browser or Electron.
 */
export async function initCapacitor(): Promise<void> {
  if (initialized || !isNative()) return;
  initialized = true;
  document.body.classList.add("capacitor-native");
  // Native suspension can precede visibilitychange in the WebView.
  void App.addListener("pause", () => window.dispatchEvent(new Event("ygdria:pause"))).catch(() => {
    /* Browser visibility and pagehide still flush drafts. */
  });

  // Android reserves system bars natively. iOS uses the WebView safe-area insets.
  try {
    await StatusBar.setOverlaysWebView({ overlay: Capacitor.getPlatform() !== "android" });
    if (Capacitor.getPlatform() === "android")
      document.documentElement.classList.add("android-inset");
    const update = () => {
      const dark = document.documentElement.dataset.theme === "dark";
      void StatusBar.setStyle({ style: dark ? Style.Dark : Style.Light }).catch(() => {});
      if (Capacitor.getPlatform() === "android") {
        const color = statusBarColor(
          getComputedStyle(document.documentElement).getPropertyValue("--color-surface"),
        );
        if (color) void StatusBar.setBackgroundColor({ color }).catch(() => {});
      }
    };
    update();
    new MutationObserver(update).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  } catch {
    /* not available */
  }

  // Soft keyboard must not cover the editor on iOS.
  try {
    if (Capacitor.getPlatform() === "ios")
      await Keyboard.setResizeMode({ mode: KeyboardResize.Native });
  } catch {
    /* not available */
  }

  // While the IME is open the phone layout is shorter and the bottom tab bar
  // would sit directly above the keyboard, eating roughly 56dp of the editing
  // area and separating the caret from the keyboard. Hide it (and reclaim the
  // space it reserved under the document) for the duration of the IME.
  try {
    const show = () => document.documentElement.classList.add("keyboard-open");
    const hide = () => document.documentElement.classList.remove("keyboard-open");
    await Keyboard.addListener("keyboardWillShow", show);
    await Keyboard.addListener("keyboardDidShow", show);
    await Keyboard.addListener("keyboardWillHide", hide);
    await Keyboard.addListener("keyboardDidHide", hide);
  } catch {
    /* not available */
  }

  // Hide the native splash screen once the first paint is done.
  try {
    await SplashScreen.hide();
  } catch {
    /* not available */
  }
}
