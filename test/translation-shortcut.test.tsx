import { useRef } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";

import { createMessage, useChatStore } from "../app/store/chat";
import { Path, UNFINISHED_INPUT } from "../app/constant";
import {
  isTranslationSession,
  openTranslationSession,
} from "../app/translation";

import {
  TranslationShortcutBridge,
  useTranslationShortcutFocus,
} from "../app/components/translation-shortcut";

function ChatInput() {
  const sessionId = useChatStore((state) => state.currentSession().id);
  const ref = useRef<HTMLTextAreaElement>(null);
  useTranslationShortcutFocus(sessionId, ref);
  return <textarea key={sessionId} ref={ref} />;
}

function App({ path = Path.Home, ready = true } = {}) {
  return (
    <MemoryRouter
      initialEntries={[path]}
      future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
    >
      <TranslationShortcutBridge ready={ready} />
      <button type="button">Other control</button>
      <Routes>
        <Route path={Path.Home} element={<ChatInput />} />
        <Route path={Path.Chat} element={<ChatInput />} />
        <Route path={Path.Settings} element={<div>Settings</div>} />
      </Routes>
    </MemoryRouter>
  );
}

function pressShortcut(repeat = false) {
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "x",
    ctrlKey: true,
    altKey: true,
    repeat,
  });
}

const currentSession = () => useChatStore.getState().currentSession();
const sessions = () => useChatStore.getState().sessions;
const input = () => screen.getByRole("textbox");

beforeEach(async () => {
  await useChatStore.persist.rehydrate();
  useChatStore.setState((state) => ({
    sessions: state.sessions.filter(
      (session) => !isTranslationSession(session),
    ),
  }));
  useChatStore.getState().clearSessions();
});

afterEach(() => {
  cleanup();
  clearMocks();
  Reflect.deleteProperty(window, "isTauri");
});

test("opens translation from Settings and focuses the chat input", () => {
  render(<App path={Path.Settings} />);

  pressShortcut();

  expect(isTranslationSession(currentSession())).toBe(true);
  expect(input()).toHaveFocus();
});

test("ignores a held shortcut and then reuses the first empty ordinary chat", () => {
  const older = currentSession();
  useChatStore.getState().newSession();
  const latest = currentSession();
  render(<App />);

  pressShortcut();
  expect(isTranslationSession(currentSession())).toBe(true);
  expect(input()).toHaveFocus();

  pressShortcut(true);
  expect(isTranslationSession(currentSession())).toBe(true);

  pressShortcut();
  expect(currentSession().id).toBe(latest.id);
  expect(
    sessions().filter((session) => !isTranslationSession(session)),
  ).toEqual([latest, older]);
  expect(input()).toHaveFocus();
});

test.each(["messages", "a saved draft"])(
  "creates a fresh ordinary chat when the first ordinary chat has %s",
  (content) => {
    useChatStore.getState().newSession();
    const latest = currentSession();
    const draftKey = UNFINISHED_INPUT(latest.id);
    if (content === "messages") {
      latest.messages.push(
        createMessage({ role: "user", content: "Previous message" }),
      );
    } else {
      localStorage.setItem(draftKey, "Unsent text");
    }
    openTranslationSession();
    render(<App path={Path.Chat} />);

    pressShortcut();

    expect(isTranslationSession(currentSession())).toBe(false);
    expect(currentSession().id).not.toBe(latest.id);
    expect(sessions()).toContain(latest);
    expect(sessions()).toHaveLength(4);
    expect(input()).toHaveValue("");
    expect(input()).toHaveFocus();
    if (content === "a saved draft") {
      expect(localStorage.getItem(draftKey)).toBe("Unsent text");
      localStorage.removeItem(draftKey);
    }
  },
);

test("creates and focuses an ordinary chat when only translation exists", () => {
  const translation = openTranslationSession();
  useChatStore.setState({ sessions: [translation], currentSessionIndex: 0 });
  render(<App path={Path.Chat} />);

  pressShortcut();

  expect(isTranslationSession(currentSession())).toBe(false);
  expect(sessions()).toHaveLength(2);
  expect(input()).toHaveFocus();
});

test("focuses the current translation input after a background shortcut queued during hydration", async () => {
  Object.defineProperty(window, "isTauri", { configurable: true, value: true });
  mockIPC(() => undefined, { shouldMockEvents: true });
  const translation = openTranslationSession();
  const { rerender } = render(<App path={Path.Chat} ready={false} />);
  const otherControl = screen.getByRole("button", { name: "Other control" });
  otherControl.focus();

  await act(async () => {
    await emit("open-translation", false);
  });
  expect(otherControl).toHaveFocus();

  rerender(<App path={Path.Chat} />);

  expect(currentSession().id).toBe(translation.id);
  expect(input()).toHaveFocus();
});
