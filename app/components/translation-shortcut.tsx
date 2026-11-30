import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  type RefObject,
} from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useLocation, useNavigate } from "react-router-dom";

import { Path, UNFINISHED_INPUT } from "../constant";
import { useChatStore } from "../store/chat";
import { isTranslationSession, openTranslationSession } from "../translation";
import { safeLocalStorage } from "../utils";

const storage = safeLocalStorage();

type ShortcutNavigationState = { focusInputForSessionId?: string };

export function useTranslationShortcutFocus(
  sessionId: string,
  inputRef: RefObject<HTMLTextAreaElement | null>,
) {
  const location = useLocation();
  const navigate = useNavigate();

  useLayoutEffect(() => {
    const state = location.state as ShortcutNavigationState | null;
    if (state?.focusInputForSessionId !== sessionId) return;

    const { focusInputForSessionId, ...remainingState } = state;
    inputRef.current?.focus({ preventScroll: true });
    navigate(location, {
      replace: true,
      state: Object.keys(remainingState).length ? remainingState : null,
    });
  }, [inputRef, location, navigate, sessionId]);
}

export function TranslationShortcutBridge({ ready }: { ready: boolean }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const pendingShortcut = useRef<boolean | undefined>(undefined);

  const handleShortcut = useEffectEvent((wasFocused: boolean) => {
    if (!ready) {
      pendingShortcut.current = wasFocused;
      return;
    }

    const store = useChatStore.getState();
    const current = store.sessions[store.currentSessionIndex];
    if (
      wasFocused &&
      (pathname === Path.Chat || pathname === Path.Home) &&
      current &&
      isTranslationSession(current)
    ) {
      const latestIndex = store.sessions.findIndex(
        (session) => !isTranslationSession(session),
      );
      const latest = store.sessions[latestIndex];
      if (
        latest &&
        latest.messages.length === 0 &&
        !storage.getItem(UNFINISHED_INPUT(latest.id))?.trim()
      ) {
        store.selectSession(latestIndex);
      } else {
        store.newSession();
      }
    } else {
      openTranslationSession();
    }

    navigate(Path.Chat, {
      state: {
        focusInputForSessionId: useChatStore.getState().currentSession().id,
      } satisfies ShortcutNavigationState,
    });
  });

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    if (isTauri()) {
      void listen<boolean>("open-translation", ({ payload }) => {
        if (!disposed) handleShortcut(payload);
      })
        .then((cleanup) => {
          if (disposed) cleanup();
          else unlisten = cleanup;
        })
        .catch((error) => {
          console.error(
            "[Desktop] Failed to listen for the translation shortcut",
            error,
          );
        });
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.altKey && event.key.toLowerCase() === "x") {
        event.preventDefault();
        if (!event.repeat) handleShortcut(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  useEffect(() => {
    if (ready && pendingShortcut.current !== undefined) {
      const wasFocused = pendingShortcut.current;
      pendingShortcut.current = undefined;
      handleShortcut(wasFocused);
    }
  }, [ready]);

  return null;
}
