import {
  getMessageTextContent,
  isDalle3,
  safeLocalStorage,
  trimTopic,
} from "../utils";

import { indexedDBStorage } from "@/app/utils/indexedDB-storage";
import { nanoid } from "nanoid";
import type {
  ClientApi,
  MultimodalContent,
  RequestMessage,
} from "../client/api";
import { getClientApi } from "../client/api";
import { ChatControllerPool } from "../client/controller";
import { showToast } from "../components/ui-lib";
import {
  DEFAULT_INPUT_TEMPLATE,
  DEFAULT_MODELS,
  DEFAULT_SYSTEM_TEMPLATE,
  KnowledgeCutOffDate,
  ServiceProvider,
  StoreKey,
} from "../constant";
import Locale, { getLang } from "../locales";
import { prettyObject } from "../utils/format";
import { createPersistStore } from "../utils/store";
import { estimateTokenLength } from "../utils/token";
import {
  DEFAULT_COMPRESS_MESSAGE_LENGTH_THRESHOLD,
  DEFAULT_HISTORY_MESSAGE_COUNT,
  ModelConfig,
  ModelType,
  useAppConfig,
} from "./config";
import { createEmptyMask, Mask } from "./mask";
import { summaryTarget } from "../client/providers";
import { createStreamUpdates } from "../utils/stream-updates";
import { deepClone } from "../utils/clone";
import { sendDesktopNotification } from "../utils/desktop-notification";
import type {
  TranslationSessionInfo,
  TranslationVerification,
} from "../translation/types";

const auxiliaryRequests = new Map<
  string,
  Partial<Record<"title" | "summary", symbol>>
>();

const localStorage = safeLocalStorage();

export type ChatMessage = RequestMessage & {
  date: string;
  streaming?: boolean;
  isError?: boolean;
  id: string;
  model?: ModelType;
  reasoning?: string;
  translationVerification?: TranslationVerification;
};

export function createMessage(override: Partial<ChatMessage>): ChatMessage {
  return {
    id: nanoid(),
    date: new Date().toLocaleString(),
    role: "user",
    content: "",
    ...override,
  };
}

export interface ChatStat {
  tokenCount: number;
  wordCount: number;
  charCount: number;
}

export interface ChatSession {
  id: string;
  topic: string;

  // The next index reserved for a message fork created from this session.
  nextForkIndex?: number;

  parentSessionId?: string;
  parentMessageId?: string;

  memoryPrompt: string;
  messages: ChatMessage[];
  stat: ChatStat;
  lastUpdate: number;
  lastSummarizeIndex: number;
  clearContextIndex?: number;

  mask: Mask;
  translation?: TranslationSessionInfo;
}

export const DEFAULT_TOPIC = Locale.Store.DefaultTopic;
export const BOT_HELLO: ChatMessage = createMessage({
  role: "assistant",
  content: Locale.Store.BotHello,
});

function createEmptySession(): ChatSession {
  return {
    id: nanoid(),
    topic: DEFAULT_TOPIC,
    nextForkIndex: 1,
    memoryPrompt: "",
    messages: [],
    stat: {
      tokenCount: 0,
      wordCount: 0,
      charCount: 0,
    },
    lastUpdate: Date.now(),
    lastSummarizeIndex: 0,

    mask: createEmptyMask(),
  };
}

const BRANCH_TOPIC_INDEX = /\[(\d+)\]$/;
const LEGACY_BRANCH_TOPIC = /(?:·\s*(?:Branch|分支))$/;

function getExistingBranchIndex(topic: string) {
  const match = topic.match(BRANCH_TOPIC_INDEX);
  if (match) return Number(match[1]);
  if (LEGACY_BRANCH_TOPIC.test(topic)) return 1;
  return undefined;
}

function getNextForkIndex(sessions: ChatSession[], parent: ChatSession) {
  const storedIndex =
    Number.isInteger(parent.nextForkIndex) && parent.nextForkIndex! > 0
      ? parent.nextForkIndex!
      : 1;
  const children = sessions.filter(
    (session) => session.parentSessionId === parent.id,
  );
  let maxExistingIndex = storedIndex - 1;
  let branchCount = 0;

  children.forEach((child) => {
    const index = getExistingBranchIndex(child.topic);
    if (index === undefined) return;
    branchCount += 1;
    maxExistingIndex = Math.max(maxExistingIndex, index);
  });

  return Math.max(storedIndex, maxExistingIndex + 1, branchCount + 1);
}

function countMessages(msgs: ChatMessage[]) {
  return msgs.reduce(
    (pre, cur) => pre + estimateTokenLength(getMessageTextContent(cur)),
    0,
  );
}

function fillTemplateWith(input: string, modelConfig: ModelConfig) {
  const cutoff =
    KnowledgeCutOffDate[modelConfig.model] ?? KnowledgeCutOffDate.default;
  // Find the model in the DEFAULT_MODELS array that matches the modelConfig.model
  const modelInfo = DEFAULT_MODELS.find((m) => m.name === modelConfig.model);

  var serviceProvider = "OpenAI";
  if (modelInfo) {
    // TODO: auto detect the providerName from the modelConfig.model

    // Directly use the providerName from the modelInfo
    serviceProvider = modelInfo.provider.providerName;
  }

  const vars = {
    ServiceProvider: serviceProvider,
    cutoff,
    model: modelConfig.model,
    time: new Date().toString(),
    lang: getLang(),
    input: input,
  };

  let output = modelConfig.template ?? DEFAULT_INPUT_TEMPLATE;

  // remove duplicate
  if (input.startsWith(output)) {
    output = "";
  }

  // must contains {{input}}
  const inputVar = "{{input}}";
  if (!output.includes(inputVar)) {
    output += "\n" + inputVar;
  }

  Object.entries(vars).forEach(([name, value]) => {
    const regex = new RegExp(`{{${name}}}`, "g");
    output = output.replace(regex, value.toString()); // Ensure value is a string
  });

  return output;
}

const DEFAULT_CHAT_STATE = {
  sessions: [createEmptySession()],
  currentSessionIndex: 0,
  lastInput: "",
};

export const useChatStore = createPersistStore(
  DEFAULT_CHAT_STATE,
  (set, _get) => {
    // Invalidates outstanding single-session undo actions after a bulk deletion.
    let sessionsRevision = 0;

    function get() {
      return {
        ..._get(),
        ...methods,
      };
    }

    const methods = {
      forkSession(messageId?: string) {
        const currentSession = get().currentSession();
        if (!currentSession) return;
        if (currentSession.translation?.kind === "translation") return;

        const messageIndex =
          messageId === undefined
            ? currentSession.messages.length - 1
            : currentSession.messages.findIndex(
                (message) => message.id === messageId,
              );
        if (messageId !== undefined && messageIndex < 0) return;

        const branchIndex =
          messageId === undefined
            ? undefined
            : getNextForkIndex(get().sessions, currentSession);
        const newSession = createEmptySession();
        newSession.topic =
          messageId === undefined
            ? currentSession.topic
            : Locale.Chat.Fork.Topic(currentSession.topic, branchIndex);
        newSession.parentSessionId = currentSession.id;
        newSession.parentMessageId =
          messageId ?? currentSession.messages.at(-1)?.id;
        newSession.messages = deepClone(
          currentSession.messages.slice(0, messageIndex + 1),
        ).map((message: ChatMessage) => ({
          ...message,
          id: nanoid(),
          streaming: false,
        }));
        newSession.mask = deepClone(currentSession.mask);
        if (
          messageId !== undefined &&
          currentSession.clearContextIndex !== undefined &&
          currentSession.clearContextIndex <= messageIndex
        ) {
          newSession.clearContextIndex = currentSession.clearContextIndex;
        }

        set((state) => {
          const insertIndex = state.currentSessionIndex + 1;
          const sessions = state.sessions.slice();
          const parent = sessions.find(
            (session) => session.id === currentSession.id,
          );
          if (branchIndex !== undefined && parent) {
            parent.nextForkIndex = branchIndex + 1;
          }
          sessions.splice(insertIndex, 0, newSession);

          return {
            currentSessionIndex: insertIndex,
            sessions,
          };
        });
        return newSession;
      },

      clearSessions() {
        sessionsRevision += 1;
        auxiliaryRequests.clear();
        ChatControllerPool.stopAll();
        const translationSession = get().sessions.find(
          (session) => session.translation?.kind === "translation",
        );
        if (translationSession) {
          const preserved = deepClone(translationSession);
          preserved.messages = [];
          preserved.memoryPrompt = "";
          preserved.stat = {
            tokenCount: 0,
            wordCount: 0,
            charCount: 0,
          };
          preserved.lastSummarizeIndex = 0;
          preserved.clearContextIndex = undefined;
          preserved.lastUpdate = Date.now();
          set(() => ({
            sessions: [preserved, createEmptySession()],
            currentSessionIndex: 1,
            lastInput: "",
            lastUpdateTime: Date.now(),
          }));
          return;
        }
        set(() => ({
          sessions: [createEmptySession()],
          currentSessionIndex: 0,
          lastInput: "",
          lastUpdateTime: Date.now(),
        }));
      },

      selectSession(index: number) {
        set({
          currentSessionIndex: index,
        });
      },

      moveSession(from: number, to: number) {
        set((state) => {
          const { sessions, currentSessionIndex: oldIndex } = state;

          if (
            (sessions[from]?.translation?.kind === "translation" && to !== 0) ||
            (sessions[to]?.translation?.kind === "translation" && from !== 0)
          ) {
            return state;
          }

          // move the session
          const newSessions = [...sessions];
          const session = newSessions[from];
          newSessions.splice(from, 1);
          newSessions.splice(to, 0, session);

          // modify current session id
          let newIndex = oldIndex === from ? to : oldIndex;
          if (oldIndex > from && oldIndex <= to) {
            newIndex -= 1;
          } else if (oldIndex < from && oldIndex >= to) {
            newIndex += 1;
          }

          return {
            currentSessionIndex: newIndex,
            sessions: newSessions,
          };
        });
      },

      newSession(mask?: Mask) {
        const session = createEmptySession();

        if (mask) {
          const config = useAppConfig.getState();
          const globalModelConfig = config.modelConfig;

          session.mask = {
            ...mask,
            modelConfig: {
              ...globalModelConfig,
              ...mask.modelConfig,
            },
          };
          session.topic = mask.name;
        }

        set((state) => ({
          currentSessionIndex: 0,
          sessions: [session].concat(state.sessions),
        }));
      },

      nextSession(delta: number) {
        const n = get().sessions.length;
        const limit = (x: number) => (x + n) % n;
        const i = get().currentSessionIndex;
        get().selectSession(limit(i + delta));
      },

      deleteSession(index: number) {
        const deletingLastSession = get().sessions.length === 1;
        const deletedSession = get().sessions.at(index);

        if (!deletedSession) return;
        if (deletedSession.translation?.kind === "translation") return;
        auxiliaryRequests.delete(deletedSession.id);

        const sessions = get().sessions.slice();
        sessions.splice(index, 1);

        const currentIndex = get().currentSessionIndex;
        let nextIndex = Math.min(
          currentIndex - Number(index < currentIndex),
          sessions.length - 1,
        );

        if (deletingLastSession) {
          nextIndex = 0;
          sessions.push(createEmptySession());
        }

        // for undo delete action
        const restoreState = {
          currentSessionIndex: get().currentSessionIndex,
          sessions: get().sessions.slice(),
        };
        const restoreRevision = sessionsRevision;

        set(() => ({
          currentSessionIndex: nextIndex,
          sessions,
        }));

        showToast(
          Locale.Home.DeleteToast,
          {
            text: Locale.Home.Revert,
            onClick() {
              if (restoreRevision !== sessionsRevision) return;
              set(() => restoreState);
            },
          },
          5000,
        );
      },

      currentSession() {
        let index = get().currentSessionIndex;
        const sessions = get().sessions;

        if (index < 0 || index >= sessions.length) {
          index = Math.min(sessions.length - 1, Math.max(0, index));
          set(() => ({ currentSessionIndex: index }));
        }

        const session = sessions[index];

        return session;
      },

      onNewMessage(message: ChatMessage, targetSession: ChatSession) {
        get().updateTargetSession(targetSession, (session) => {
          session.messages = session.messages.concat();
          session.lastUpdate = Date.now();
        });

        get().updateStat(message, targetSession);

        get().summarizeSession(false, targetSession);
      },

      async onUserInput(content: string, attachImages?: string[]) {
        const session = get().currentSession();
        const isTranslation = session.translation?.kind === "translation";
        const translationFollowsGlobal =
          isTranslation && session.mask.syncGlobalConfig;
        const modelConfig = translationFollowsGlobal
          ? useAppConfig.getState().modelConfig
          : session.mask.modelConfig;
        const requestModelConfig = isTranslation
          ? { ...modelConfig, reasoning: "none" as const }
          : modelConfig;
        const verificationContext =
          isTranslation && session.translation?.verificationEnabled
            ? deepClone(session.mask.context)
            : undefined;
        const verificationEnabledAtSend =
          isTranslation && session.translation?.verificationEnabled === true;

        if (translationFollowsGlobal) {
          get().updateTargetSession(session, (current) => {
            current.mask.modelConfig = { ...modelConfig };
          });
        }

        let mContent: string | MultimodalContent[] = fillTemplateWith(
          content,
          modelConfig,
        );

        if (attachImages && attachImages.length > 0) {
          mContent = [
            ...(content ? [{ type: "text" as const, text: content }] : []),
            ...attachImages.map((url) => ({
              type: "image_url" as const,
              image_url: { url },
            })),
          ];
        }

        let userMessage: ChatMessage = createMessage({
          role: "user",
          content: mContent,
        });

        const botMessage: ChatMessage = createMessage({
          role: "assistant",
          streaming: true,
          model: modelConfig.model,
        });

        // get recent messages
        const recentMessages = await get().getMessagesWithMemory();
        const sendMessages = recentMessages.concat(userMessage);
        const messageIndex = session.messages.length + 1;

        // save user's and bot's message
        get().updateTargetSession(session, (session) => {
          const savedUserMessage = {
            ...userMessage,
            content: mContent,
          };
          session.messages = session.messages.concat([
            savedUserMessage,
            botMessage,
          ]);
        });

        const api: ClientApi = getClientApi(
          modelConfig.providerName,
          modelConfig.providerId,
        );
        const verifyTranslation = (translation: string) => {
          const source = content.trim();
          const reverseInput = translation.trim();
          if (
            !verificationContext ||
            !source ||
            !reverseInput ||
            !verificationEnabledAtSend
          ) {
            return;
          }

          const verificationMessages = verificationContext.concat(
            createMessage({ role: "user", content: reverseInput }),
          );
          void api.llm
            .chat({
              messages: verificationMessages,
              config: { ...requestModelConfig, stream: false },
              onFinish(reverseTranslation, response) {
                if (response?.ok === false) return;
                const reverse = reverseTranslation.trim();
                if (!reverse) return;
                get().updateTargetSession(session, (current) => {
                  const message = current.messages.find(
                    (candidate) => candidate.id === botMessage.id,
                  );
                  if (!message) return;
                  message.translationVerification =
                    reverse === source
                      ? { status: "matched" }
                      : { status: "mismatch", reverseTranslation: reverse };
                  current.messages = current.messages.concat();
                });
              },
              onError(error) {
                console.error("[Translation verification] failed ", error);
              },
            })
            .catch((error) => {
              console.error("[Translation verification] failed ", error);
            });
        };
        const updates = createStreamUpdates(() => {
          get().updateTargetSession(session, (current) => {
            if (
              current.messages.some((message) => message.id === botMessage.id)
            )
              current.messages = current.messages.concat();
          });
        });
        // make request
        api.llm.chat({
          messages: sendMessages,
          config: { ...requestModelConfig, stream: true },
          onReasoning(reasoning) {
            botMessage.reasoning = reasoning;
            updates.schedule();
          },
          onUpdate(message) {
            botMessage.streaming = true;
            if (message) {
              botMessage.content = message;
            }
            updates.schedule();
          },
          async onFinish(message) {
            updates.finish();
            botMessage.streaming = false;
            if (message) {
              botMessage.content = message;
              botMessage.date = new Date().toLocaleString();
              get().onNewMessage(botMessage, session);
              if (isTranslation) {
                verifyTranslation(message);
              }
              if (!isTranslation) {
                void sendDesktopNotification(session.topic, message);
              }
            }
            ChatControllerPool.remove(session.id, botMessage.id);
          },
          onError(error) {
            updates.finish();
            const isAborted =
              error.name === "AbortError" ||
              error.message?.includes?.("aborted");
            if (!isAborted)
              botMessage.content +=
                "\n\n" +
                prettyObject({
                  error: true,
                  message: error.message,
                });
            botMessage.streaming = false;
            userMessage.isError = !isAborted;
            botMessage.isError = !isAborted;
            get().updateTargetSession(session, (session) => {
              session.messages = session.messages.concat();
            });
            ChatControllerPool.remove(
              session.id,
              botMessage.id ?? messageIndex,
            );

            console.error("[Chat] failed ", error);
          },
          onController(controller) {
            // collect controller for stop/retry
            ChatControllerPool.addController(
              session.id,
              botMessage.id ?? messageIndex,
              controller,
            );
          },
        });
      },

      getMemoryPrompt() {
        const session = get().currentSession();

        if (session.memoryPrompt.length) {
          return {
            role: "system",
            content: Locale.Store.Prompt.History(session.memoryPrompt),
            date: "",
          } as ChatMessage;
        }
      },

      async getMessagesWithMemory() {
        const session = get().currentSession();
        const modelConfig = session.mask.modelConfig;
        const clearContextIndex = session.clearContextIndex ?? 0;
        const messages = session.messages.slice();
        const totalMessageCount = session.messages.length;

        // in-context prompts
        const contextPrompts = session.mask.context.slice();

        // system prompts, to get close to OpenAI Web ChatGPT
        const shouldInjectSystemPrompts =
          modelConfig.enableInjectSystemPrompts &&
          (session.mask.modelConfig.model.startsWith("gpt-") ||
            session.mask.modelConfig.model.startsWith("chatgpt-"));

        var systemPrompts: ChatMessage[] = [];

        if (shouldInjectSystemPrompts) {
          systemPrompts = [
            createMessage({
              role: "system",
              content: fillTemplateWith("", {
                ...modelConfig,
                template: DEFAULT_SYSTEM_TEMPLATE,
              }),
            }),
          ];
          console.log(
            "[Global System Prompt] ",
            systemPrompts.at(0)?.content ?? "empty",
          );
        }
        const memoryPrompt = get().getMemoryPrompt();
        // long term memory
        const shouldSendLongTermMemory =
          modelConfig.sendMemory &&
          session.memoryPrompt &&
          session.memoryPrompt.length > 0 &&
          session.lastSummarizeIndex > clearContextIndex;
        const longTermMemoryPrompts =
          shouldSendLongTermMemory && memoryPrompt ? [memoryPrompt] : [];
        const longTermMemoryStartIndex = session.lastSummarizeIndex;

        // short term memory
        const shortTermMemoryStartIndex = Math.max(
          0,
          totalMessageCount - modelConfig.historyMessageCount,
        );

        // lets concat send messages, including 4 parts:
        // 0. system prompt: to get close to OpenAI Web ChatGPT
        // 1. long term memory: summarized memory messages
        // 2. pre-defined in-context prompts
        // 3. short term memory: latest n messages
        // 4. newest input message
        const memoryStartIndex = shouldSendLongTermMemory
          ? Math.min(longTermMemoryStartIndex, shortTermMemoryStartIndex)
          : shortTermMemoryStartIndex;
        // and if user has cleared history messages, we should exclude the memory too.
        const contextStartIndex = Math.max(clearContextIndex, memoryStartIndex);
        // Legacy routes reuse max_tokens as a history budget; SDK instances
        // configure output limits per model, so only the message count applies.
        const maxTokenThreshold = modelConfig.providerId
          ? Infinity
          : modelConfig.max_tokens;

        // get recent messages as much as possible
        const reversedRecentMessages = [];
        for (
          let i = totalMessageCount - 1, tokenCount = 0;
          i >= contextStartIndex && tokenCount < maxTokenThreshold;
          i -= 1
        ) {
          const msg = messages[i];
          if (!msg || msg.isError) continue;
          tokenCount += estimateTokenLength(getMessageTextContent(msg));
          reversedRecentMessages.push(msg);
        }
        // concat all messages
        const recentMessages = [
          ...systemPrompts,
          ...longTermMemoryPrompts,
          ...contextPrompts,
          ...reversedRecentMessages.reverse(),
        ];

        return recentMessages;
      },

      updateMessage(
        sessionIndex: number,
        messageIndex: number,
        updater: (message?: ChatMessage) => void,
      ) {
        const sessions = get().sessions;
        const session = sessions.at(sessionIndex);
        const messages = session?.messages;
        updater(messages?.at(messageIndex));
        set(() => ({ sessions }));
      },

      resetSession(session: ChatSession) {
        auxiliaryRequests.delete(session.id);
        get().updateTargetSession(session, (session) => {
          session.messages = [];
          session.memoryPrompt = "";
        });
      },

      summarizeSession(
        refreshTitle: boolean = false,
        targetSession: ChatSession,
      ) {
        if (targetSession.translation?.kind === "translation") return;
        const config = useAppConfig.getState();
        const session = get().sessions.find((s) => s.id === targetSession.id);
        if (!session) return;
        const requestState = auxiliaryRequests.get(session.id) ?? {};
        auxiliaryRequests.set(session.id, requestState);
        const beginRequest = (task: "title" | "summary") => {
          const token = Symbol(task);
          requestState[task] = token;
          const lastMessageId = session.messages.at(-1)?.id;
          const messageCount = session.messages.length;
          const clearContextIndex = session.clearContextIndex;
          return () => {
            const current = get().sessions.find((s) => s.id === session.id);
            return auxiliaryRequests.get(session.id)?.[task] === token &&
              current?.messages.length === messageCount &&
              current.messages.at(-1)?.id === lastMessageId &&
              current.clearContextIndex === clearContextIndex
              ? current
              : undefined;
          };
        };
        const modelConfig = session.mask.modelConfig;
        // skip summarize when using dalle3?
        if (isDalle3(modelConfig.model)) {
          return;
        }

        // Titles and summaries follow the selected instance unless overridden.
        const { model, providerName, providerId } = summaryTarget(modelConfig);
        const api: ClientApi = getClientApi(
          providerName as ServiceProvider,
          providerId,
        );

        const messages = session.messages;
        const titleMessages = messages.filter(
          (message) =>
            !message.isError &&
            !message.streaming &&
            getMessageTextContent(message).trim(),
        );
        const lastMessage = messages.at(-1);
        const hasReply =
          lastMessage?.role === "assistant" &&
          !lastMessage.isError &&
          !lastMessage.streaming &&
          getMessageTextContent(lastMessage).trim();
        if (
          titleMessages.length > 0 &&
          ((config.enableAutoGenerateTitle &&
            session.topic === DEFAULT_TOPIC &&
            hasReply) ||
            refreshTitle)
        ) {
          const topicMessages = titleMessages
            .slice(-Math.max(1, modelConfig.historyMessageCount))
            .concat(
              createMessage({
                role: "user",
                content: Locale.Store.Prompt.Topic,
              }),
            );
          const isCurrent = beginRequest("title");
          const previousTopic = session.topic;
          const onTitleError = (error: Error) => {
            const current = isCurrent();
            if (!current || current.topic !== previousTopic) return;
            console.error("[Title] ", error);
            if (refreshTitle) showToast(Locale.Store.Error);
          };
          api.llm.chat({
            outputTask: "title",
            messages: topicMessages,
            config: {
              ...modelConfig,
              model,
              stream: false,
              providerName,
              providerId,
            },
            onFinish(message, responseRes) {
              const current = isCurrent();
              if (!current || current.topic !== previousTopic) return;
              const topic = trimTopic(message.trim());
              if (responseRes?.ok && topic) {
                get().updateTargetSession(
                  current,
                  (session) => (session.topic = topic),
                );
              } else {
                onTitleError(
                  new Error("Title response was unsuccessful or empty."),
                );
              }
            },
            onError: onTitleError,
          });
        }
        const summarizeIndex = Math.max(
          session.lastSummarizeIndex,
          session.clearContextIndex ?? 0,
        );
        let toBeSummarizedMsgs = messages
          .filter((msg) => !msg.isError)
          .slice(summarizeIndex);

        const historyMsgLength = countMessages(toBeSummarizedMsgs);

        // Same legacy-only max_tokens budget, keyed on the summary target route.
        if (
          !providerId &&
          historyMsgLength > (modelConfig?.max_tokens || 4000)
        ) {
          const n = toBeSummarizedMsgs.length;
          toBeSummarizedMsgs = toBeSummarizedMsgs.slice(
            Math.max(0, n - modelConfig.historyMessageCount),
          );
        }
        const memoryPrompt = session.memoryPrompt
          ? createMessage({
              role: "system",
              content: Locale.Store.Prompt.History(session.memoryPrompt),
            })
          : undefined;
        if (memoryPrompt) {
          // add memory prompt
          toBeSummarizedMsgs.unshift(memoryPrompt);
        }

        const lastSummarizeIndex = session.messages.length;

        console.log(
          "[Chat History] ",
          toBeSummarizedMsgs,
          historyMsgLength,
          modelConfig.compressMessageLengthThreshold,
        );

        if (
          historyMsgLength > modelConfig.compressMessageLengthThreshold &&
          modelConfig.sendMemory
        ) {
          /** Destruct max_tokens while summarizing
           * this param is just shit
           **/
          const { max_tokens, ...modelcfg } = modelConfig;
          const isCurrent = beginRequest("summary");
          api.llm.chat({
            outputTask: "summary",
            messages: toBeSummarizedMsgs.concat(
              createMessage({
                // Gemini via the AI SDK rejects system messages after the first user turn.
                role: providerId ? "user" : "system",
                content: Locale.Store.Prompt.Summarize,
                date: "",
              }),
            ),
            config: {
              ...modelcfg,
              stream: true,
              model,
              providerName,
              providerId,
            },
            onFinish(message, responseRes) {
              if (responseRes?.ok && message.trim() && isCurrent()) {
                console.log("[Memory] ", message);
                get().updateTargetSession(session, (session) => {
                  session.lastSummarizeIndex = lastSummarizeIndex;
                  session.memoryPrompt = message.trim();
                });
              }
            },
            onError(err) {
              console.error("[Summarize] ", err);
            },
          });
        }
      },

      updateStat(message: ChatMessage, session: ChatSession) {
        get().updateTargetSession(session, (session) => {
          session.stat.charCount += message.content.length;
          // TODO: should update chat count and word count
        });
      },
      updateTargetSession(
        targetSession: ChatSession,
        updater: (session: ChatSession) => void,
      ) {
        const sessions = get().sessions;
        const index = sessions.findIndex((s) => s.id === targetSession.id);
        if (index < 0) return;
        updater(sessions[index]);
        set(() => ({ sessions }));
      },
      async clearAllData() {
        auxiliaryRequests.clear();
        await indexedDBStorage.clear();
        localStorage.clear();
        location.reload();
      },
      setLastInput(lastInput: string) {
        set({
          lastInput,
        });
      },
    };

    return methods;
  },
  {
    name: StoreKey.Chat,
    version: 3.6,
    migrate(persistedState, version) {
      const state = persistedState as any;
      const newState = JSON.parse(
        JSON.stringify(state),
      ) as typeof DEFAULT_CHAT_STATE;

      if (version < 2) {
        newState.sessions = [];

        const oldSessions = state.sessions;
        for (const oldSession of oldSessions) {
          const newSession = createEmptySession();
          newSession.topic = oldSession.topic;
          newSession.messages = [...oldSession.messages];
          newSession.mask.modelConfig.sendMemory = true;
          newSession.mask.modelConfig.historyMessageCount =
            DEFAULT_HISTORY_MESSAGE_COUNT;
          newSession.mask.modelConfig.compressMessageLengthThreshold =
            DEFAULT_COMPRESS_MESSAGE_LENGTH_THRESHOLD;
          newState.sessions.push(newSession);
        }
      }

      if (version < 3) {
        // migrate id to nanoid
        newState.sessions.forEach((s) => {
          s.id = nanoid();
          s.messages.forEach((m) => (m.id = nanoid()));
        });
      }

      // Enable `enableInjectSystemPrompts` attribute for old sessions.
      // Resolve issue of old sessions not automatically enabling.
      if (version < 3.1) {
        newState.sessions.forEach((s) => {
          if (
            // Exclude those already set by user
            !s.mask.modelConfig.hasOwnProperty("enableInjectSystemPrompts")
          ) {
            // Because users may have changed this configuration,
            // the user's current configuration is used instead of the default
            const config = useAppConfig.getState();
            s.mask.modelConfig.enableInjectSystemPrompts =
              config.modelConfig.enableInjectSystemPrompts;
          }
        });
      }

      // add default summarize model for every session
      if (version < 3.2) {
        newState.sessions.forEach((s) => {
          const config = useAppConfig.getState();
          s.mask.modelConfig.compressModel = config.modelConfig.compressModel;
          s.mask.modelConfig.compressProviderName =
            config.modelConfig.compressProviderName;
        });
      }
      // revert default summarize model for every session
      if (version < 3.3) {
        newState.sessions.forEach((s) => {
          s.mask.modelConfig.compressModel = "";
          s.mask.modelConfig.compressProviderName = "";
        });
      }

      // Move sessions that still carry the old built-in count to the larger
      // context default while preserving explicitly different values.
      if (version < 3.4) {
        newState.sessions.forEach((s) => {
          if (s.mask.modelConfig.historyMessageCount === 4) {
            s.mask.modelConfig.historyMessageCount =
              DEFAULT_HISTORY_MESSAGE_COUNT;
          }
        });
      }

      if (version < 3.5) {
        newState.sessions.forEach((s) => {
          const threshold = s.mask.modelConfig.compressMessageLengthThreshold;
          if (threshold === 1000 || threshold === 256000) {
            s.mask.modelConfig.compressMessageLengthThreshold =
              DEFAULT_COMPRESS_MESSAGE_LENGTH_THRESHOLD;
          }
        });
      }

      if (version < 3.6) {
        newState.sessions.forEach((session) => {
          session.nextForkIndex = getNextForkIndex(newState.sessions, session);
        });
      }

      return newState as any;
    },
  },
);
