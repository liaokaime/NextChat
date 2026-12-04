/** @jest-environment node */
import { jest } from "@jest/globals";

const isTauri = jest.fn(() => true);
const isFocused = jest.fn<() => Promise<boolean>>();
const unminimize = jest.fn<() => Promise<void>>();
const show = jest.fn<() => Promise<void>>();
const setFocus = jest.fn<() => Promise<void>>();
const isPermissionGranted = jest.fn<() => Promise<boolean>>();
const requestPermission = jest.fn<() => Promise<NotificationPermission>>();
const onAction = jest.fn<
  (
    callback: (event: { actionId: string }) => void,
  ) => Promise<{ unregister: jest.Mock }>
>();
const sendNotification = jest.fn();

jest.unstable_mockModule("@tauri-apps/api/core", () => ({ isTauri }));
jest.unstable_mockModule("@tauri-apps/api/window", () => ({
  getCurrentWindow: jest.fn(() => ({
    isFocused,
    unminimize,
    show,
    setFocus,
  })),
}));
jest.unstable_mockModule("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted,
  onAction,
  requestPermission,
  sendNotification,
}));

const {
  initializeDesktopNotificationActions,
  sendDesktopNotification,
} = await import(
  "../app/utils/desktop-notification"
);

beforeEach(() => {
  isTauri.mockReset().mockReturnValue(true);
  isFocused.mockReset().mockResolvedValue(false);
  unminimize.mockReset().mockResolvedValue(undefined);
  show.mockReset().mockResolvedValue(undefined);
  setFocus.mockReset().mockResolvedValue(undefined);
  isPermissionGranted.mockReset().mockResolvedValue(true);
  requestPermission.mockReset().mockResolvedValue("granted");
  onAction.mockReset().mockResolvedValue({ unregister: jest.fn() });
  sendNotification.mockReset();
});

test("focuses the main window when a notification is clicked", async () => {
  let action: ((event: { actionId: string }) => void) | undefined;
  onAction.mockImplementation(async (callback: unknown) => {
    action = callback as (event: { actionId: string }) => void;
    return { unregister: jest.fn() };
  });

  const dispose = initializeDesktopNotificationActions();
  await Promise.resolve();
  action?.({ actionId: "tap" });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(unminimize).toHaveBeenCalledTimes(1);
  expect(show).toHaveBeenCalledTimes(1);
  expect(setFocus).toHaveBeenCalledTimes(1);
  dispose?.();
});

test("does not focus the window for unrelated notification actions", async () => {
  let action: ((event: { actionId: string }) => void) | undefined;
  onAction.mockImplementation(async (callback: unknown) => {
    action = callback as (event: { actionId: string }) => void;
    return { unregister: jest.fn() };
  });

  const dispose = initializeDesktopNotificationActions();
  await Promise.resolve();
  action?.({ actionId: "other" });
  await Promise.resolve();

  expect(unminimize).not.toHaveBeenCalled();
  expect(show).not.toHaveBeenCalled();
  expect(setFocus).not.toHaveBeenCalled();
  dispose?.();
});

test("does not use native notifications outside Tauri", async () => {
  isTauri.mockReturnValue(false);

  await sendDesktopNotification("Topic", "Reply");

  expect(isFocused).not.toHaveBeenCalled();
  expect(sendNotification).not.toHaveBeenCalled();
});

test("does not notify while the desktop window is focused", async () => {
  isFocused.mockResolvedValue(true);

  await sendDesktopNotification("Topic", "Reply");

  expect(isPermissionGranted).not.toHaveBeenCalled();
  expect(sendNotification).not.toHaveBeenCalled();
});

test("requests permission and sends a summarized notification in the background", async () => {
  isPermissionGranted.mockResolvedValue(false);
  const reply = `  first line\nsecond line ${"x".repeat(220)}  `;

  await sendDesktopNotification("  Topic  ", reply);

  expect(requestPermission).toHaveBeenCalledTimes(1);
  expect(sendNotification).toHaveBeenCalledWith({
    title: "Topic",
    body: expect.stringMatching(/^first line second line x+…$/),
  });
});

test("does not send when notification permission is denied", async () => {
  isPermissionGranted.mockResolvedValue(false);
  requestPermission.mockResolvedValue("denied");

  await expect(sendDesktopNotification("Topic", "Reply")).resolves.toBeUndefined();

  expect(sendNotification).not.toHaveBeenCalled();
});

test("ignores native notification failures", async () => {
  isPermissionGranted.mockRejectedValue(new Error("permission unavailable"));

  await expect(sendDesktopNotification("Topic", "Reply")).resolves.toBeUndefined();
});
