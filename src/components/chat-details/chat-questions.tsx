import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ErrorState } from "@pablozaiden/webapp/web";
import type { Chat, TranscriptMessage } from "@/shared";
import type { HarnessQuestionRequest } from "@/shared/harness-questions";
import type { QuestionInfo } from "@/shared/harness-events";
import { formatHarnessQuestions, isQuestionOpen } from "@/shared/harness-questions";
import { apiRequest } from "../../lib/api-client";
import { getClankyClientId } from "../../lib/clanky-client-id";
import {
  clearStoredConversationComposerDraft,
  createConversationComposerDraftPersistence,
  getStoredConversationComposerDraft,
} from "../../lib/conversation-composer-drafts";
import { useVoiceAudioOwner } from "../../lib/voice-audio-ownership";
import { useDraftFlush } from "../../hooks/useDraftFlush";
import { useVoiceRecorder, type UseVoiceRecorderResult } from "../../hooks/useVoiceRecorder";
import type { ComposerAttachment } from "@/shared/message-attachments";
import { uploadComposerAttachments } from "../../lib/image-attachments";
import { ImageAttachmentControl, type ImageAttachmentControlHandle } from "../ImageAttachmentControl";
import { MicrophoneIcon } from "../common";
import { VoiceListeningPanel } from "../conversation-composer/voice-listening-panel";

const actionClass = "py-1 text-xs text-gray-500 underline decoration-dotted underline-offset-2 hover:text-gray-900 disabled:opacity-50 dark:text-gray-400 dark:hover:text-gray-100";

function isQuestionAnswerInput(target: EventTarget | null): target is HTMLInputElement | HTMLTextAreaElement {
  return target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement
    && (target.type === "text" || target.type === "number");
}

function SecretForm({ chatId, request, readOnly, onChatSnapshot }: {
  chatId: string;
  request: HarnessQuestionRequest;
  readOnly: boolean;
  onChatSnapshot: (chat: Chat) => void;
}) {
  const [value, setValue] = useState("");
  const [show, setShow] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const disabled = readOnly || submitting || request.status !== "pending";

  async function submit(declined: boolean): Promise<void> {
    if (disabled || !declined && !value.length) return;
    const body = JSON.stringify({ value: declined ? null : value });
    setValue("");
    setShow(false);
    setError(undefined);
    setSubmitting(true);
    const controller = new AbortController();
    operation.current = controller;
    try {
      const { chat } = await apiRequest<{ chat: Chat }>(
        `/api/chats/${encodeURIComponent(chatId)}/secrets/${encodeURIComponent(request.requestId)}`, {
          method: "POST", body, headers: { "content-type": "application/json" },
          signal: controller.signal, action: "Supply private secret",
        },
      );
      onChatSnapshot(chat);
    } catch {
      if (!controller.signal.aborted) setError("Private delivery could not be confirmed. Refresh the conversation before entering the secret again.");
    } finally {
      if (!controller.signal.aborted) setSubmitting(false);
    }
  }

  return (
    <div className="space-y-3 border-t border-gray-200 px-4 py-3 text-gray-900 dark:border-gray-700 dark:text-gray-100">
      <div className="break-words text-sm font-medium">Private secret: {request.questions[0]?.header}</div>
      <p className="break-words text-sm">{request.questions[0]?.question}</p>
      <p className="text-xs text-gray-500 dark:text-gray-400">
        Saved privately on the execution host, not in chat. Reusable in this conversation for 24 hours.
        {" "}Agent commands and processes running as the same OS user can read it. The CLI may print or retain it.
      </p>
      <label className="block text-xs text-gray-500 dark:text-gray-400">
        Your secret
        <textarea
          aria-label="Your secret" autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
          rows={3} disabled={disabled}
          className={`mt-1 block w-full resize-y rounded border border-gray-200 bg-transparent px-2 py-1.5 text-sm text-gray-900 dark:border-gray-700 dark:text-gray-100 ${show ? "" : "[-webkit-text-security:disc]"}`}
          value={value} onChange={(event) => setValue(event.target.value)} />
      </label>
      {(request.error ?? error) && <ErrorState title="Secret could not be delivered" description={request.error ?? error} />}
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <button type="button" className={actionClass} disabled={disabled || !value.length} onClick={() => void submit(false)}>
          {submitting || request.status === "submitting" ? "Delivering secret" : request.status === "unconfirmed" ? "Delivery unconfirmed" : "Provide secret"}
        </button>
        <button type="button" className={actionClass} disabled={disabled} onClick={() => void submit(true)}>Decline</button>
        <button type="button" className={actionClass} disabled={disabled} aria-pressed={show} onClick={() => setShow((current) => !current)}>
          {show ? "Hide secret" : "Show secret"}
        </button>
      </div>
    </div>
  );
}

function allowsText(question: QuestionInfo): boolean {
  return question.custom !== false && question.valueType !== "number" && question.valueType !== "integer";
}

function answerDraftId(chatId: string, requestId: string, index: number): string {
  // Keep the chat reference after the colon for the composer's shared-chat storage policy.
  return `answer-${encodeURIComponent(requestId)}-${index}:${chatId}`;
}

function QuestionField({
  question, index, requestId, values, custom, attachments, otherAttachments, disabled, numbered,
  onValues, onCustom, onAttachments, onProcessingChange, voice, onDictate,
}: {
  question: QuestionInfo; index: number; requestId: string; values: string[]; custom: string;
  disabled: boolean; numbered: boolean; onValues: (values: string[]) => void; onCustom: (value: string) => void;
  attachments: ComposerAttachment[]; otherAttachments: ComposerAttachment[];
  onAttachments: (attachments: ComposerAttachment[]) => void; onProcessingChange: (processing: boolean) => void;
  voice?: UseVoiceRecorderResult;
  onDictate?: () => void;
}) {
  const name = `question-${requestId}-${index}`;
  const attachmentControl = useRef<ImageAttachmentControlHandle>(null);
  const textAnswer = allowsText(question);
  const label = question.options.length ? "Other answer" : "Your answer";
  const audioOwner = useVoiceAudioOwner();
  const inputClass = "mt-1 block w-full rounded border border-gray-200 bg-transparent px-2 py-1.5 text-sm text-gray-900 dark:border-gray-700 dark:text-gray-100";

  return (
    <fieldset disabled={disabled} aria-label={numbered ? `Answer ${index + 1}` : "Answer"} className="min-w-0 space-y-2">
      {numbered && <legend className="text-sm font-medium">{index + 1}.</legend>}
      {question.options.map((option) => (
        <label key={option.label} className="flex cursor-pointer items-start gap-2 text-sm">
          <input type={question.multiple ? "checkbox" : "radio"} name={name} disabled={!!voice}
            className="mt-1 shrink-0" checked={values.includes(option.label)}
            onChange={(event) => {
              if (!question.multiple) { onCustom(""); onAttachments([]); }
              onValues(question.multiple
                ? event.target.checked ? [...values, option.label] : values.filter((value) => value !== option.label)
                : [option.label]);
            }} />
          <span className="min-w-0 break-words">{option.label}
            {option.description && <span className="ml-2 text-xs text-gray-500 dark:text-gray-400">{option.description}</span>}
          </span>
        </label>
      ))}
      {voice ? <VoiceListeningPanel voice={voice} /> : question.custom !== false && (
        <div className="flex items-end gap-1">
          <label className="min-w-0 flex-1 text-xs text-gray-500 dark:text-gray-400">
            {label}
            {textAnswer ? (
              <textarea aria-label={label} rows={3} className={`${inputClass} resize-y`}
                minLength={question.minLength} maxLength={question.maxLength} value={custom}
                onPaste={(event) => attachmentControl.current?.handlePaste(event)}
                onChange={(event) => onCustom(event.target.value)} />
            ) : (
              <input aria-label={label} type="number" className={inputClass} value={custom}
                step={question.valueType === "integer" ? 1 : "any"} min={question.minimum} max={question.maximum}
                onChange={(event) => onCustom(event.target.value)} />
            )}
          </label>
          {textAnswer && onDictate && (
            <button type="button" aria-label="Dictate answer" title="Dictate answer"
              className="flex size-11 shrink-0 items-center justify-center rounded-lg text-[var(--wapp-primary)] hover:bg-[var(--wapp-surface-pill)] disabled:opacity-50"
              disabled={!!audioOwner} onClick={onDictate}>
              <MicrophoneIcon size="h-5 w-5" />
            </button>
          )}
        </div>
      )}
      {textAnswer && (
        <ImageAttachmentControl
          ref={attachmentControl}
          attachments={attachments}
          otherAttachments={otherAttachments}
          imagesOnly
          onChange={(next) => {
            onAttachments(next);
            if (next.length && !question.multiple) onValues([]);
          }}
          onProcessingChange={onProcessingChange}
          disabled={disabled || !!voice}
          showTrigger={false}
        />
      )}
    </fieldset>
  );
}

function QuestionForm({
  chatId,
  request,
  prompt,
  readOnly,
  transcriptionAvailable,
  onChatSnapshot,
}: {
  chatId: string;
  request: HarnessQuestionRequest;
  prompt: ReactNode;
  readOnly: boolean;
  transcriptionAvailable: boolean;
  onChatSnapshot: (chat: Chat) => void;
}) {
  const [values, setValues] = useState<string[][]>(() => request.questions.map(() => []));
  const [drafts] = useState(() => request.questions.map((question, index) => {
    if (!allowsText(question)) return;
    const id = answerDraftId(chatId, request.requestId, index);
    return createConversationComposerDraftPersistence(id);
  }));
  const [custom, setCustom] = useState(() => drafts.map((draft, index) => {
    if (!draft) return "";
    return getStoredConversationComposerDraft(answerDraftId(chatId, request.requestId, index))?.message ?? "";
  }));
  useDraftFlush(useCallback(() => drafts.forEach((draft) => draft?.flush()), [drafts]));
  const [attachments, setAttachments] = useState<ComposerAttachment[][]>(() => request.questions.map(() => []));
  const [processing, setProcessing] = useState<boolean[]>(() => request.questions.map(() => false));
  const [submitting, setSubmitting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string>();
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const disabled = readOnly || submitting || stopping || request.status !== "pending";
  const answers = values.map((selection, index) => custom[index]?.trim() ? [...selection, custom[index]!.trim()] : selection);
  const [voiceIndex, setVoiceIndex] = useState(0);
  const canDictate = transcriptionAvailable && !disabled;
  const voice = useVoiceRecorder({
    enabled: canDictate,
    onTranscript(text) {
      if (!canDictate) return;
      const question = request.questions[voiceIndex]!;
      const current = custom[voiceIndex]!;
      const answer = current && !/\s$/.test(current) ? `${current} ${text}` : current + text;
      if (question.maxLength !== undefined && answer.length > question.maxLength) {
        setError(`The dictated answer exceeds the ${question.maxLength} character limit.`);
        return;
      }
      updateCustom(voiceIndex, answer);
    },
  });
  const dictating = voice.status !== "idle";
  const cancelVoice = voice.cancel;
  useEffect(() => {
    if (dictating && !canDictate) cancelVoice();
  }, [canDictate, cancelVoice, dictating]);

  function updateValues(index: number, selection: string[]): void {
    setValues((current) => current.map((value, position) => position === index ? selection : value));
  }

  function updateCustom(index: number, text: string): void {
    setCustom((current) => current.map((value, position) => position === index ? text : value));
    drafts[index]?.schedule(text);
    if (text && !request.questions[index]!.multiple) updateValues(index, []);
  }

  async function submit(): Promise<void> {
    if (disabled || dictating || processing.some(Boolean)) return;
    const controller = new AbortController();
    operation.current = controller;
    setSubmitting(true);
    setError(undefined);
    try {
      const flatComposerAttachments = attachments.flat();
      const uploadedFlat = flatComposerAttachments.length > 0
        ? await uploadComposerAttachments(
            `/api/chats/${encodeURIComponent(chatId)}`,
            flatComposerAttachments,
            { signal: controller.signal },
          )
        : [];
      let uploadOffset = 0;
      const uploadedGroups = attachments.map((group) =>
        group.map(() => uploadedFlat[uploadOffset++]!),
      );
      const { chat } = await apiRequest<{ chat: Chat }>(
        `/api/chats/${encodeURIComponent(chatId)}/questions/${encodeURIComponent(request.requestId)}`,
        {
          method: "POST",
          body: JSON.stringify({
            answers,
            attachments: uploadedGroups,
            clientId: getClankyClientId(),
          }),
          headers: { "content-type": "application/json" },
          signal: controller.signal, action: "Answer chat question",
        },
      );
      drafts.forEach((draft) => draft?.clear());
      onChatSnapshot(chat);
      setAttachments(request.questions.map(() => []));
    } catch (failure) {
      if (!controller.signal.aborted) setError(String(failure));
    } finally {
      if (!controller.signal.aborted) setSubmitting(false);
    }
  }

  async function stopSubagent(): Promise<void> {
    if (readOnly || stopping || request.scope.kind !== "child") return;
    const controller = new AbortController();
    operation.current?.abort();
    operation.current = controller;
    setStopping(true);
    setError(undefined);
    try {
      await apiRequest(`/api/chats/${encodeURIComponent(chatId)}/activity/${encodeURIComponent(request.scope.activityId)}/stop`, {
        method: "POST", body: "{}", headers: { "content-type": "application/json" },
        signal: controller.signal, action: "Stop subagent activity",
      });
    } catch (failure) {
      if (!controller.signal.aborted) setError(String(failure));
    } finally {
      if (!controller.signal.aborted) { setStopping(false); setSubmitting(false); }
    }
  }

  return (
    <div className="space-y-3 border-t border-gray-200 px-4 py-3 text-gray-900 dark:border-gray-700 dark:text-gray-100">
      <div className="text-xs text-gray-500 dark:text-gray-400">
        {request.blocking ? "Waiting for your answer" : "Question"}
      </div>
      {prompt}
      {request.questions.map((question, index) => (
        <QuestionField key={index} question={question} index={index} requestId={request.requestId}
          numbered={request.questions.length > 1}
          values={values[index]!} custom={custom[index]!} disabled={disabled || processing[index]!}
          attachments={attachments[index]!} otherAttachments={attachments.flatMap((group, position) => position === index ? [] : group)}
          voice={dictating && voiceIndex === index ? voice : undefined}
          onDictate={canDictate && !dictating ? () => {
            setVoiceIndex(index);
            setError(undefined);
            void voice.start();
          } : undefined}
          onValues={(selection) => updateValues(index, selection)}
          onAttachments={(images) => setAttachments((current) => current.map((value, position) => position === index ? images : value))}
          onProcessingChange={(busy) => setProcessing((current) => current.map((value, position) => position === index ? busy : value))}
          onCustom={(text) => updateCustom(index, text)} />
      ))}
      {(request.error ?? error) && <ErrorState title="Question could not be updated" description={request.error ?? error} />}
      <button type="button" className={actionClass} disabled={disabled || dictating || processing.some(Boolean) || answers.some((answer, index) => !answer.length && !attachments[index]!.length && request.questions[index]!.required !== false)} onClick={() => void submit()}>
        {submitting || request.status === "submitting" ? "Sending answer"
          : request.status === "queued" ? "Answer queued" : request.status === "unconfirmed" ? "Delivery unconfirmed" : "Send answer"}
      </button>
      {request.scope.kind === "child" && (
        <button type="button" className={`${actionClass} ml-3 hover:text-red-600`} disabled={readOnly || stopping} onClick={() => void stopSubagent()}>
          {stopping ? "Stopping Subagent" : "Stop Subagent"}
        </button>
      )}
    </div>
  );
}

export function ChatQuestions({
  chatId,
  requests,
  questionMessages,
  renderMessage,
  readOnly,
  transcriptionAvailable,
  onChatSnapshot,
  onAnswerInputFocusChange,
}: {
  chatId: string;
  requests: HarnessQuestionRequest[];
  questionMessages: ReadonlyMap<string, TranscriptMessage>;
  renderMessage: (message: TranscriptMessage) => ReactNode;
  readOnly: boolean;
  transcriptionAvailable: boolean;
  onChatSnapshot: (chat: Chat) => void;
  onAnswerInputFocusChange: (focused: boolean) => void;
}) {
  const visible = requests.filter(isQuestionOpen);

  const cleared = useRef(new Set<string>());
  useEffect(() => {
    const closed = new Set<string>();
    for (const request of requests) {
      if (request.secretIdentifier !== undefined || isQuestionOpen(request)) continue;
      const key = `${chatId}:${request.requestId}`;
      closed.add(key);
      if (cleared.current.has(key)) continue;
      request.questions.forEach((question, index) => {
        if (allowsText(question)) clearStoredConversationComposerDraft(answerDraftId(chatId, request.requestId, index));
      });
    }
    cleared.current = closed;
  }, [chatId, requests]);

  useEffect(() => {
    if (!visible.length) onAnswerInputFocusChange(false);
  }, [onAnswerInputFocusChange, visible.length]);

  if (!visible.length) return null;
  return (
    <div
      onFocusCapture={(event) => {
        if (isQuestionAnswerInput(event.target)) onAnswerInputFocusChange(true);
      }}
      onBlurCapture={(event) => {
        if (
          isQuestionAnswerInput(event.target)
          && !isQuestionAnswerInput(event.relatedTarget)
        ) {
          onAnswerInputFocusChange(false);
        }
      }}
    >
      {visible.map((request) => {
        if (request.secretIdentifier !== undefined) {
          return <SecretForm key={request.requestId} chatId={chatId} request={request} readOnly={readOnly} onChatSnapshot={onChatSnapshot} />;
        }
        const messageId = request.transcript?.questionMessageId;
        const message = messageId ? questionMessages.get(messageId) : undefined;
        const prompt = renderMessage({
          ...message,
          id: messageId ?? request.requestId,
          role: "assistant",
          timestamp: message?.timestamp ?? request.createdAt,
          content: message?.content.trim() ? message.content : formatHarnessQuestions(request.questions),
          question: { requestId: request.requestId, scope: request.scope, status: request.status },
        });
        return <QuestionForm key={`${chatId}:${request.requestId}`} chatId={chatId} request={request}
          transcriptionAvailable={transcriptionAvailable}
          prompt={prompt} readOnly={readOnly} onChatSnapshot={onChatSnapshot} />;
      })}
    </div>
  );
}
