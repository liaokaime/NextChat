import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";

const MAX_NOTIFICATION_BODY_LENGTH = 180;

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
