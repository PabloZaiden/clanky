import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ErrorState, FocusPreservingButton } from "@pablozaiden/webapp/web";
import type { Chat, QueuedChatMessage, TranscriptMessage } from "@/shared";
import type { HarnessQuestionRequest } from "@/shared/harness-questions";
import type { QuestionInfo } from "@/shared/harness-events";
import {
  allowsTextQuestionAnswer,
  canDirectSubmitQueuedMessageForQuestion,
  formatHarnessQuestions,
  getQuestionAnswerLimit,
  isQuestionOpen,
} from "@/shared/harness-questions";
import { apiRequest } from "../../lib/api-client";
import { getClankyClientId } from "../../lib/clanky-client-id";
import {
  answerDraftId,
  createConversationComposerDraftPersistence,
  getStoredConversationComposerDraft,
} from "../../lib/conversation-composer-drafts";
import { useVoiceAudioOwner } from "../../lib/voice-audio-ownership";
import { useDraftFlush } from "../../hooks/useDraftFlush";
import { useVoiceRecorder, type UseVoiceRecorderResult } from "../../hooks/useVoiceRecorder";
import type { ComposerAttachment } from "@/shared/message-attachments";
import {
  createRestoredComposerAttachments,
  revokeComposerAttachments,
  uploadComposerAttachments,
} from "../../lib/image-attachments";
import { ImageAttachmentControl, type ImageAttachmentControlHandle } from "../ImageAttachmentControl";
import { MicrophoneIcon } from "../common";
import { ArrowUpIcon } from "../common/Icons";
import { VoiceListeningPanel } from "../conversation-composer/voice-listening-panel";
import "../conversation-composer/composer.css";
import { useHarnessInputReconciliationStatuses } from "../harness-input-reconciliation";
import { getEligibleQueuedQuestionMessages } from "./queued-question-answers";
import type {
  EligibleQueuedQuestionMessage,
  LinkedQueuedQuestionTarget,
  QueuedQuestionFillCommand,
} from "./types";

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

function formatQueuedPreview(message: QueuedChatMessage): string {
  const text = message.content.trim().replace(/\s+/g, " ");
  const imageCount = message.attachments?.length ?? 0;
  const imageSuffix = imageCount > 0 ? `${imageCount} image${imageCount === 1 ? "" : "s"}` : "";
  if (text && imageSuffix) return `${text} · ${imageSuffix}`;
  return text || imageSuffix;
}

function QuestionField({
  question, index, requestId, values, custom, attachments, otherAttachments, disabled, numbered,
  directSubmit, availableQueuedMessages, linkedQueuedMessage, focusNonce,
  canSubmit, submitting, onSubmit,
  onValues, onCustom, onAttachments, onProcessingChange, onSelectQueuedMessage, onUnlinkQueuedMessage,
  voice, canSendVoice, onDictate,
}: {
  question: QuestionInfo; index: number; requestId: string; values: string[]; custom: string;
  disabled: boolean; numbered: boolean;
  directSubmit: boolean;
  availableQueuedMessages: readonly EligibleQueuedQuestionMessage[];
  linkedQueuedMessage?: EligibleQueuedQuestionMessage;
  focusNonce: number;
  canSubmit: boolean;
  submitting: boolean;
  onSubmit: () => void;
  onValues: (values: string[]) => void; onCustom: (value: string) => void;
  attachments: ComposerAttachment[]; otherAttachments: ComposerAttachment[];
  onAttachments: (attachments: ComposerAttachment[]) => void; onProcessingChange: (processing: boolean) => void;
  onSelectQueuedMessage: (message: QueuedChatMessage) => void;
  onUnlinkQueuedMessage: () => void;
  voice?: UseVoiceRecorderResult;
  canSendVoice: boolean;
  onDictate?: () => void;
}) {
  const name = `question-${requestId}-${index}`;
  const inputId = useId();
  const attachmentControl = useRef<ImageAttachmentControlHandle>(null);
  const textAnswer = allowsTextQuestionAnswer(question);
  const limit = getQuestionAnswerLimit(question);
  const overLimit = textAnswer && custom.length > limit;
  const textarea = useRef<HTMLTextAreaElement>(null);
  const measureRef = useRef<HTMLTextAreaElement>(null);
  const voiceFocused = useRef(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  const fitTextarea = useCallback(() => {
    const field = textarea.current;
    const mirror = measureRef.current;
    if (!field || !mirror || !field.clientWidth) return;
    const line = Number.parseFloat(getComputedStyle(field).lineHeight);
    if (!Number.isFinite(line) || line <= 0) return;
    mirror.value = field.value;
    const rows = Math.round(mirror.scrollHeight / line);
    const height = Math.min(8, Math.max(1, rows)) * line;
    if (height !== field.offsetHeight) field.style.height = `${height}px`;
  }, []);

  useEffect(() => {
    if (disabled || voice || availableQueuedMessages.length <= 1) {
      setPickerOpen(false);
    }
  }, [availableQueuedMessages.length, disabled, voice]);

  useEffect(() => {
    if (focusNonce <= 0) return;
    const field = textarea.current;
    if (!field) return;
    field.scrollIntoView({ block: "nearest" });
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
  }, [focusNonce]);

  useLayoutEffect(() => {
    fitTextarea();
  }, [custom, fitTextarea, textAnswer, voice]);

  useLayoutEffect(() => {
    const field = textarea.current;
    if (!textAnswer || voice || !field) return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fitTextarea);
    });
    observer.observe(field);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [fitTextarea, textAnswer, voice]);

  useLayoutEffect(() => {
    const field = textarea.current;
    if (!voice && voiceFocused.current && field) {
      voiceFocused.current = false;
      field.focus({ preventScroll: true });
      field.setSelectionRange(field.value.length, field.value.length);
    }
  }, [voice]);
  const label = question.options.length ? "Other answer" : "Your answer";
  const audioOwner = useVoiceAudioOwner();
  const canUseQueued = textAnswer && !disabled && !voice && availableQueuedMessages.length > 0;
  const hasCustomText = custom.trim().length > 0;
  const canSendCustom = canSubmit && hasCustomText;
  const canDictateAnswer = Boolean(onDictate) && !disabled && !audioOwner;

  return (
    <fieldset disabled={disabled} aria-label={numbered ? `Answer ${index + 1}` : "Answer"} className="min-w-0 space-y-2"
      onFocusCapture={() => { voiceFocused.current = !!voice; }}
      onBlurCapture={() => { voiceFocused.current = false; }}>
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
      {voice ? (
        <VoiceListeningPanel
          voice={voice}
          sendLabel="Send answer"
          sendDisabled={!canSendVoice}
        />
      ) : question.custom !== false && (
        <div className="space-y-1.5">
          <label htmlFor={inputId} className="sr-only">
            {label}
          </label>
          {canUseQueued && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                className="py-0.5 text-xs font-medium text-[var(--wapp-primary)] underline decoration-dotted underline-offset-2 hover:opacity-80 disabled:opacity-50"
                aria-expanded={availableQueuedMessages.length > 1 ? pickerOpen : undefined}
                onClick={() => {
                  if (availableQueuedMessages.length === 1) {
                    onSelectQueuedMessage(availableQueuedMessages[0]!.message);
                  } else {
                    setPickerOpen((current) => !current);
                  }
                }}
              >
                {availableQueuedMessages.length === 1
                  ? `Use Queue #${availableQueuedMessages[0]!.queueNumber}`
                  : "Use queued"}
              </button>
            </div>
          )}
          {pickerOpen && availableQueuedMessages.length > 1 && (
            <div className="space-y-1 rounded border border-gray-200 bg-[var(--wapp-surface)] p-1 dark:border-gray-700">
              {availableQueuedMessages.map((entry) => {
                const sendsDirectly = directSubmit && canDirectSubmitQueuedMessageForQuestion(entry.message, question);
                return (
                  <button
                    key={entry.message.id}
                    type="button"
                    className="flex w-full items-baseline justify-between gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-[var(--wapp-surface-pill)]"
                    onClick={() => {
                      setPickerOpen(false);
                      onSelectQueuedMessage(entry.message);
                    }}
                  >
                    <span className="min-w-0 truncate text-gray-900 dark:text-gray-100">
                      <span className="mr-1.5 font-semibold text-[var(--wapp-primary)]">
                        Queue #{entry.queueNumber}
                      </span>
                      {formatQueuedPreview(entry.message)}
                    </span>
                    <span className="shrink-0 text-[11px] text-gray-500 dark:text-gray-400">
                      {sendsDirectly ? "Send" : "Fill"}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {linkedQueuedMessage && (
            <div className="inline-flex items-center gap-1.5 rounded-full bg-[var(--wapp-surface-pill)] px-2.5 py-0.5 text-xs text-gray-700 dark:text-gray-200">
              <span>
                From <strong className="font-semibold text-[var(--wapp-primary)]">Queue #{linkedQueuedMessage.queueNumber}</strong>
              </span>
              <button
                type="button"
                aria-label="Unlink queued message"
                className="px-0.5 text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
                onClick={onUnlinkQueuedMessage}
              >
                ×
              </button>
            </div>
          )}
          <div className="clanky-composer-box clanky-question-composer" data-invalid={overLimit || undefined}>
            <div
              className="clanky-composer-editor"
              onClick={(event) => {
                if (event.target === event.currentTarget) {
                  event.currentTarget.querySelector<HTMLElement>("textarea:not([aria-hidden]), input")?.focus();
                }
              }}
            >
              {textAnswer ? (
                <>
                  <textarea
                    id={inputId}
                    ref={textarea}
                    aria-label={label}
                    placeholder={label}
                    rows={1}
                    minLength={question.minLength}
                    maxLength={limit}
                    aria-invalid={overLimit}
                    value={custom}
                    onPaste={(event) => attachmentControl.current?.handlePaste(event)}
                    onKeyDown={(event) => {
                      if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && canSendCustom) {
                        event.preventDefault();
                        onSubmit();
                      }
                    }}
                    onChange={(event) => onCustom(event.target.value)}
                  />
                  <textarea ref={measureRef} readOnly aria-hidden="true" tabIndex={-1} />
                </>
              ) : (
                <input
                  id={inputId}
                  aria-label={label}
                  placeholder={label}
                  type="number"
                  value={custom}
                  step={question.valueType === "integer" ? 1 : "any"}
                  min={question.minimum}
                  max={question.maximum}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && canSendCustom) {
                      event.preventDefault();
                      onSubmit();
                    }
                  }}
                  onChange={(event) => onCustom(event.target.value)}
                />
              )}
            </div>
            <div className="clanky-composer-actions">
              {textAnswer && (
                <button
                  type="button"
                  aria-label="Dictate answer"
                  title="Dictate answer"
                  disabled={!canDictateAnswer}
                  onClick={onDictate}
                >
                  <MicrophoneIcon size="h-5 w-5" />
                </button>
              )}
              <FocusPreservingButton
                type="button"
                disabled={!canSendCustom}
                aria-busy={submitting && hasCustomText ? true : undefined}
                aria-label="Send answer"
                title="Send answer"
                onClick={onSubmit}
              >
                <span className="clanky-composer-submit" aria-hidden="true">
                  {submitting && hasCustomText ? (
                    <span
                      className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent"
                      aria-hidden="true"
                    />
                  ) : (
                    <ArrowUpIcon size="h-5 w-5" />
                  )}
                </span>
              </FocusPreservingButton>
            </div>
          </div>
        </div>
      )}
      {overLimit && <p role="alert" className="text-xs text-red-600 dark:text-red-400">
        Shorten this answer to {limit} characters ({custom.length} entered).
      </p>}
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
  eligibleQueuedMessages,
  queuedFillCommand,
  linkedQuestionTargets,
  externalSubmitting,
  onDirectSubmitQueuedAnswer,
  onFillQueuedAnswer,
  onLinkedQueuedMessagesChange,
  onChatSnapshot,
}: {
  chatId: string;
  request: HarnessQuestionRequest;
  prompt: ReactNode;
  readOnly: boolean;
  transcriptionAvailable: boolean;
  eligibleQueuedMessages: readonly EligibleQueuedQuestionMessage[];
  queuedFillCommand?: QueuedQuestionFillCommand | null;
  linkedQuestionTargets?: ReadonlyMap<string, LinkedQueuedQuestionTarget>;
  externalSubmitting: boolean;
  onDirectSubmitQueuedAnswer?: (requestId: string, queuedMessage: QueuedChatMessage) => Promise<void>;
  onFillQueuedAnswer?: (requestId: string, questionIndex: number, queuedMessage: QueuedChatMessage) => void;
  onLinkedQueuedMessagesChange?: (
    requestId: string,
    links: ReadonlyArray<{ questionIndex: number; queuedMessageId: string }>,
  ) => void;
  onChatSnapshot: (chat: Chat) => void;
}) {
  const [values, setValues] = useState<string[][]>(() => request.questions.map(() => []));
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const [drafts] = useState(() => request.questions.map((question, index) => {
    if (!allowsTextQuestionAnswer(question)) return;
    const id = answerDraftId(chatId, request.requestId, index);
    return createConversationComposerDraftPersistence(id);
  }));
  const [custom, setCustom] = useState(() => drafts.map((draft, index) => {
    if (!draft) return "";
    return getStoredConversationComposerDraft(answerDraftId(chatId, request.requestId, index))?.message ?? "";
  }));
  const customRef = useRef(custom);
  customRef.current = custom;
  useDraftFlush(useCallback(() => drafts.forEach((draft) => draft?.flush()), [drafts]));
  const [attachments, setAttachments] = useState<ComposerAttachment[][]>(() => request.questions.map(() => []));
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  useEffect(() => () => {
    attachmentsRef.current.forEach((group) => revokeComposerAttachments(group));
  }, []);
  const [linkedQueuedIds, setLinkedQueuedIds] = useState<(string | null)[]>(() => request.questions.map(() => null));
  const [focusNonces, setFocusNonces] = useState<number[]>(() => request.questions.map(() => 0));
  const [processing, setProcessing] = useState<boolean[]>(() => request.questions.map(() => false));
  const [submitting, setSubmitting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string>();
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const disabled = readOnly || submitting || externalSubmitting || stopping || request.status !== "pending";
  const buildAnswers = (
    nextValues: readonly string[][],
    nextCustom: readonly string[],
  ): string[][] => nextValues.map((selection, idx) => (
    nextCustom[idx]?.trim() ? [...selection, nextCustom[idx]!] : selection
  ));
  const isQuestionAnswerValid = (
    questionIndex: number,
    answer: readonly string[],
    customText: string,
  ): boolean => {
    const question = request.questions[questionIndex]!;
    if (allowsTextQuestionAnswer(question) && customText.length > getQuestionAnswerLimit(question)) return false;
    return answer.length > 0 || attachmentsRef.current[questionIndex]!.length > 0 || question.required === false;
  };
  const answers = buildAnswers(values, custom);
  const [voiceIndex, setVoiceIndex] = useState(0);
  const canDictate = transcriptionAvailable && !disabled;
  const submitRef = useRef<(override?: { index: number; customText: string }) => Promise<void>>(async () => {});
  const voice = useVoiceRecorder({
    enabled: canDictate,
    onTranscript(text, action) {
      if (!canDictate) return;
      const current = customRef.current[voiceIndex]!;
      const answer = current && !/\s$/.test(current) ? `${current} ${text}` : current + text;
      updateCustom(voiceIndex, answer);
      if (action === "send") {
        void submitRef.current({ index: voiceIndex, customText: answer });
      }
    },
  });
  const dictating = voice.status !== "idle";
  const canSubmit = !disabled && !dictating && !processing.some(Boolean) && answers.every((answer, index) => (
    isQuestionAnswerValid(index, answer, custom[index]!)
  ));
  const cancelVoice = voice.cancel;
  useEffect(() => {
    if (dictating && !canDictate) cancelVoice();
  }, [canDictate, cancelVoice, dictating]);

  const eligibleQueuedById = useMemo(
    () => new Map(eligibleQueuedMessages.map((entry) => [entry.message.id, entry])),
    [eligibleQueuedMessages],
  );

  const submissionInFlight = submitting || externalSubmitting || request.status === "submitting";

  // Drop links if a queued message was removed, edited, or admitted elsewhere,
  // preserving them while this submission is in flight so a rollback to pending retains links.
  useEffect(() => {
    if (submissionInFlight) return;
    setLinkedQueuedIds((current) => {
      let changed = false;
      const next = current.map((id) => {
        if (id !== null && !eligibleQueuedById.has(id)) {
          changed = true;
          return null;
        }
        return id;
      });
      return changed ? next : current;
    });
  }, [eligibleQueuedById, submissionInFlight]);

  useEffect(() => {
    if (!onLinkedQueuedMessagesChange) return;
    const links: Array<{ questionIndex: number; queuedMessageId: string }> = [];
    linkedQueuedIds.forEach((queuedMessageId, questionIndex) => {
      if (queuedMessageId && (submissionInFlight || eligibleQueuedById.has(queuedMessageId))) {
        links.push({ questionIndex, queuedMessageId });
      }
    });
    onLinkedQueuedMessagesChange(request.requestId, links);
  }, [eligibleQueuedById, linkedQueuedIds, onLinkedQueuedMessagesChange, request.requestId, submissionInFlight]);

  useEffect(() => () => {
    onLinkedQueuedMessagesChange?.(request.requestId, []);
  }, [onLinkedQueuedMessagesChange, request.requestId]);

  const replaceAttachmentsAt = useCallback((index: number, nextGroup: ComposerAttachment[]): void => {
    setAttachments((current) => current.map((group, position) => {
      if (position !== index) return group;
      const retainedIds = new Set(nextGroup.map((item) => item.id));
      revokeComposerAttachments(group.filter((item) => !retainedIds.has(item.id)));
      return nextGroup;
    }));
  }, []);

  const updateValues = useCallback((index: number, selection: string[]): void => {
    setValues((current) => current.map((value, position) => position === index ? selection : value));
    if (!request.questions[index]!.multiple && selection.length > 0) {
      setLinkedQueuedIds((current) => current[index] === null ? current : current.map((id, pos) => pos === index ? null : id));
    }
  }, [request.questions]);

  function updateCustom(index: number, text: string): void {
    setCustom((current) => current.map((value, position) => position === index ? text : value));
    drafts[index]?.schedule(text);
    if (text && !request.questions[index]!.multiple) updateValues(index, []);
    if (!text.trim() && (attachmentsRef.current[index]?.length ?? 0) === 0) {
      setLinkedQueuedIds((current) => current[index] === null ? current : current.map((id, pos) => pos === index ? null : id));
    }
  }

  const updateAttachments = useCallback((index: number, images: ComposerAttachment[]): void => {
    replaceAttachmentsAt(index, images);
    if (images.length === 0 && !customRef.current[index]?.trim()) {
      setLinkedQueuedIds((current) => current[index] === null ? current : current.map((id, pos) => pos === index ? null : id));
    }
  }, [replaceAttachmentsAt]);

  const clearLinkedQuestion = useCallback((index: number): void => {
    setLinkedQueuedIds((current) => current.map((id, pos) => pos === index ? null : id));
    setCustom((current) => current.map((value, pos) => pos === index ? "" : value));
    drafts[index]?.clear();
    replaceAttachmentsAt(index, []);
  }, [drafts, replaceAttachmentsAt]);

  const fillFromQueuedMessage = useCallback((index: number, queuedMessage: QueuedChatMessage): void => {
    const question = request.questions[index];
    if (!question || !allowsTextQuestionAnswer(question)) return;
    const restored = createRestoredComposerAttachments(queuedMessage.attachments ?? []);
    setLinkedQueuedIds((current) => {
      const previousIndex = current.findIndex((id, pos) => id === queuedMessage.id && pos !== index);
      if (previousIndex >= 0) {
        drafts[previousIndex]?.clear();
      }
      return current.map((id, pos) => {
        if (pos === index) return queuedMessage.id;
        if (id === queuedMessage.id) return null;
        return id;
      });
    });
    setCustom((current) => current.map((value, pos) => {
      if (pos === index) return queuedMessage.content;
      if (linkedQueuedIds[pos] === queuedMessage.id) return "";
      return value;
    }));
    drafts[index]?.schedule(queuedMessage.content);
    setAttachments((current) => current.map((group, pos) => {
      if (pos === index) {
        revokeComposerAttachments(group);
        return restored;
      }
      if (linkedQueuedIds[pos] === queuedMessage.id) {
        revokeComposerAttachments(group);
        return [];
      }
      return group;
    }));
    if (!question.multiple && (queuedMessage.content || restored.length > 0)) {
      updateValues(index, []);
    }
    setFocusNonces((current) => current.map((nonce, pos) => pos === index ? nonce + 1 : nonce));
  }, [drafts, linkedQueuedIds, request.questions, updateValues]);

  const lastFillNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!queuedFillCommand || queuedFillCommand.nonce === lastFillNonceRef.current) return;
    lastFillNonceRef.current = queuedFillCommand.nonce;
    if (queuedFillCommand.requestId === request.requestId) {
      fillFromQueuedMessage(queuedFillCommand.questionIndex, queuedFillCommand.queuedMessage);
      return;
    }
    // If another open question request claimed this queued message, unlink it here.
    const conflictIndex = linkedQueuedIds.findIndex((id) => id === queuedFillCommand.queuedMessage.id);
    if (conflictIndex >= 0) {
      clearLinkedQuestion(conflictIndex);
    }
  }, [clearLinkedQuestion, fillFromQueuedMessage, linkedQueuedIds, queuedFillCommand, request.requestId]);

  function handleSelectQueuedMessage(index: number, queuedMessage: QueuedChatMessage): void {
    const question = request.questions[index];
    if (!question) return;
    const isDirect = request.questions.length === 1
      && !question.multiple
      && canDirectSubmitQueuedMessageForQuestion(queuedMessage, question);
    if (isDirect && onDirectSubmitQueuedAnswer) {
      void onDirectSubmitQueuedAnswer(request.requestId, queuedMessage);
      return;
    }
    if (onFillQueuedAnswer) {
      onFillQueuedAnswer(request.requestId, index, queuedMessage);
      return;
    }
    fillFromQueuedMessage(index, queuedMessage);
  }

  async function submit(override?: { index: number; customText: string }): Promise<void> {
    const nextCustom = override
      ? customRef.current.map((value, pos) => pos === override.index ? override.customText : value)
      : customRef.current;
    const nextValues = override && override.customText && !request.questions[override.index]!.multiple
      ? valuesRef.current.map((value, pos) => pos === override.index ? [] : value)
      : valuesRef.current;
    const nextAnswers = buildAnswers(nextValues, nextCustom);
    const allowed = override
      ? (!disabled && !processing.some(Boolean) && nextAnswers.every((answer, pos) => (
          isQuestionAnswerValid(pos, answer, nextCustom[pos]!)
        )))
      : canSubmit;
    if (!allowed) return;
    const consumedQueuedMessageIds = [
      ...new Set(
        linkedQueuedIds.filter((id): id is string => id !== null && eligibleQueuedById.has(id)),
      ),
    ];
    const controller = new AbortController();
    operation.current = controller;
    setSubmitting(true);
    setError(undefined);
    try {
      const currentAttachments = attachmentsRef.current;
      const flatComposerAttachments = currentAttachments.flat();
      const uploadedFlat = flatComposerAttachments.length > 0
        ? await uploadComposerAttachments(
            `/api/chats/${encodeURIComponent(chatId)}`,
            flatComposerAttachments,
            { signal: controller.signal },
          )
        : [];
      let uploadOffset = 0;
      const uploadedGroups = currentAttachments.map((group) =>
        group.map(() => uploadedFlat[uploadOffset++]!),
      );
      const { chat } = await apiRequest<{ chat: Chat }>(
        `/api/chats/${encodeURIComponent(chatId)}/questions/${encodeURIComponent(request.requestId)}`,
        {
          method: "POST",
          body: JSON.stringify({
            answers: nextAnswers,
            attachments: uploadedGroups,
            clientId: getClankyClientId(),
            ...(consumedQueuedMessageIds.length > 0 ? { consumedQueuedMessageIds } : {}),
          }),
          headers: { "content-type": "application/json" },
          signal: controller.signal, action: "Answer chat question",
        },
      );
      drafts.forEach((draft) => draft?.clear());
      setLinkedQueuedIds(request.questions.map(() => null));
      currentAttachments.forEach((group) => revokeComposerAttachments(group));
      setAttachments(request.questions.map(() => []));
      onChatSnapshot(chat);
    } catch (failure) {
      if (!controller.signal.aborted) setError(String(failure));
    } finally {
      if (!controller.signal.aborted) setSubmitting(false);
    }
  }
  submitRef.current = submit;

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
      {request.questions.map((question, index) => {
        const currentLinkedId = linkedQueuedIds[index] ?? null;
        const linkedEntry = currentLinkedId ? eligibleQueuedById.get(currentLinkedId) : undefined;
        const excludedIds = new Set(linkedQueuedIds.filter((id): id is string => id !== null));
        if (linkedQuestionTargets) {
          for (const queuedMessageId of linkedQuestionTargets.keys()) {
            excludedIds.add(queuedMessageId);
          }
        }
        const availableQueued = eligibleQueuedMessages.filter((entry) => !excludedIds.has(entry.message.id));
        const directSubmit = request.questions.length === 1 && !question.multiple && Boolean(onDirectSubmitQueuedAnswer);
        const canSendVoice = !disabled && !processing.some(Boolean) && answers.every((answer, pos) => (
          pos === index || isQuestionAnswerValid(pos, answer, custom[pos]!)
        ));
        return (
          <QuestionField key={index} question={question} index={index} requestId={request.requestId}
            numbered={request.questions.length > 1}
            directSubmit={directSubmit}
            availableQueuedMessages={availableQueued}
            linkedQueuedMessage={linkedEntry}
            focusNonce={focusNonces[index]!}
            canSubmit={canSubmit}
            submitting={submissionInFlight}
            onSubmit={() => void submit()}
            values={values[index]!} custom={custom[index]!} disabled={disabled || processing[index]!}
            attachments={attachments[index]!} otherAttachments={attachments.flatMap((group, position) => position === index ? [] : group)}
            voice={dictating && voiceIndex === index ? voice : undefined}
            canSendVoice={canSendVoice}
            onDictate={canDictate && !dictating ? () => {
              setVoiceIndex(index);
              setError(undefined);
              void voice.start();
            } : undefined}
            onValues={(selection) => updateValues(index, selection)}
            onAttachments={(images) => updateAttachments(index, images)}
            onProcessingChange={(busy) => setProcessing((current) => current.map((value, position) => position === index ? busy : value))}
            onCustom={(text) => updateCustom(index, text)}
            onSelectQueuedMessage={(message) => handleSelectQueuedMessage(index, message)}
            onUnlinkQueuedMessage={() => clearLinkedQuestion(index)} />
        );
      })}
      {(request.error ?? error) && <ErrorState title="Question could not be updated" description={request.error ?? error} />}
      <button type="button" className={actionClass} disabled={!canSubmit} onClick={() => void submit()}>
        {submitting || externalSubmitting || request.status === "submitting" ? "Sending answer"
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
  queuedMessages,
  harness,
  transcriptMessageIds,
  planningKickoffMessageId,
  questionMessages,
  renderMessage,
  readOnly,
  transcriptionAvailable,
  queuedFillCommand,
  linkedQuestionTargets,
  externalSubmittingRequestId,
  onDirectSubmitQueuedAnswer,
  onFillQueuedAnswer,
  onLinkedQueuedMessagesChange,
  onChatSnapshot,
  onAnswerInputFocusChange,
}: {
  chatId: string;
  requests: HarnessQuestionRequest[];
  queuedMessages?: readonly QueuedChatMessage[];
  harness?: Chat["state"]["harness"];
  transcriptMessageIds?: ReadonlySet<string>;
  planningKickoffMessageId?: string;
  questionMessages: ReadonlyMap<string, TranscriptMessage>;
  renderMessage: (message: TranscriptMessage) => ReactNode;
  readOnly: boolean;
  transcriptionAvailable: boolean;
  queuedFillCommand?: QueuedQuestionFillCommand | null;
  linkedQuestionTargets?: ReadonlyMap<string, LinkedQueuedQuestionTarget>;
  externalSubmittingRequestId?: string | null;
  onDirectSubmitQueuedAnswer?: (requestId: string, queuedMessage: QueuedChatMessage) => Promise<void>;
  onFillQueuedAnswer?: (requestId: string, questionIndex: number, queuedMessage: QueuedChatMessage) => void;
  onLinkedQueuedMessagesChange?: (
    requestId: string,
    links: ReadonlyArray<{ questionIndex: number; queuedMessageId: string }>,
  ) => void;
  onChatSnapshot: (chat: Chat) => void;
  onAnswerInputFocusChange: (focused: boolean) => void;
}) {
  const visible = requests.filter(isQuestionOpen);
  const reconciliationStatuses = useHarnessInputReconciliationStatuses();
  const eligibleQueuedMessages = useMemo(
    () => (readOnly || !queuedMessages?.length
      ? []
      : getEligibleQueuedQuestionMessages({
          messages: queuedMessages,
          harness,
          reconciliationStatuses,
          transcriptMessageIds,
          planningKickoffMessageId,
        })),
    [harness, planningKickoffMessageId, queuedMessages, readOnly, reconciliationStatuses, transcriptMessageIds],
  );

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
          eligibleQueuedMessages={eligibleQueuedMessages}
          queuedFillCommand={queuedFillCommand}
          linkedQuestionTargets={linkedQuestionTargets}
          externalSubmitting={externalSubmittingRequestId === request.requestId}
          onDirectSubmitQueuedAnswer={onDirectSubmitQueuedAnswer}
          onFillQueuedAnswer={onFillQueuedAnswer}
          onLinkedQueuedMessagesChange={onLinkedQueuedMessagesChange}
          prompt={prompt} readOnly={readOnly} onChatSnapshot={onChatSnapshot} />;
      })}
    </div>
  );
}
