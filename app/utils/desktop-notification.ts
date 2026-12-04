import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  isPermissionGranted,
  onAction,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";

const MAX_NOTIFICATION_BODY_LENGTH = 180;

export function initializeDesktopNotificationActions() {
  if (!isTauri()) return;

  let disposed = false;
  let unregister: (() => Promise<void>) | undefined;

  void onAction(({ actionId }) => {
    if (actionId !== "tap") return;

    void (async () => {
      try {
        const window = getCurrentWindow();
        await window.unminimize();
        await window.show();
        await window.setFocus();
      } catch (error) {
        console.debug("[Desktop notification] could not focus window", error);
      }
    })();
  })
    .then((listener) => {
      if (disposed) {
        void listener.unregister();
      } else {
        unregister = () => listener.unregister();
      }
    })
    .catch((error) => {
      console.debug(
        "[Desktop notification] action listener unavailable",
        error,
      );
    });

  return () => {
    disposed = true;
    void unregister?.();
  };
}

function summarizeNotificationBody(message: string) {
  const summary = message.replace(/\s+/g, " ").trim();
  if (summary.length <= MAX_NOTIFICATION_BODY_LENGTH) return summary;
  return `${Array.from(summary)
    .slice(0, MAX_NOTIFICATION_BODY_LENGTH - 1)
    .join("")}…`;
}

export async function sendDesktopNotification(title: string, message: string) {
  if (!isTauri()) return;

  const body = summarizeNotificationBody(message);
  if (!body) return;

  try {
    if (await getCurrentWindow().isFocused()) return;

    let permissionGranted = await isPermissionGranted();
    if (!permissionGranted) {
      permissionGranted = (await requestPermission()) === "granted";
    }
    if (!permissionGranted) return;

    sendNotification({
      title: title.trim() || "NextChat",
      body,
    });
  } catch (error) {
    // Notifications are supplementary and must never interrupt a chat reply.
    console.debug("[Desktop notification] unavailable", error);
  }
}
