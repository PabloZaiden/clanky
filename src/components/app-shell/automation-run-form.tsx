import { useEffect, useRef, useState } from "react";
import { Button, CheckboxField, ErrorState, FormActions, Modal, SelectField, type WebAppRoute } from "@pablozaiden/webapp/web";
import type { Automation, AutomationRun } from "@/shared";
import type { AutomationPlan, AutomationStepRun } from "@/shared/automation-workflow";
import type { ComposerAttachment } from "@/shared/message-attachments";
import type { RunAutomationRequest } from "@/contracts/schemas";
import { automationExecutionPath, planAutomation, runAutomation } from "../../hooks/useAutomations";
import { isApiErrorCode } from "../../lib/api-error";
import { createRestoredComposerAttachments, uploadComposerAttachments } from "../../lib/image-attachments";
import { ImageAttachmentControl, type ImageAttachmentControlHandle } from "../ImageAttachmentControl";
import { PaperclipIcon } from "../common";
import { formatDate, sourceLabel } from "../ConfiguredAutomationsSection";
import { AutomationInputs, initialInputs } from "./automation-inputs";
import { AutomationGraph } from "./automation-graph";
import { DataValue } from "./automation-values";

export function stepName(step: AutomationStepRun) {
  return step.key === step.stepId ? step.name : `${step.name} · ${step.key.slice(step.stepId.length + 1)}`;
}

export function AutomationRunForm({ automation, previous, initialStep, onClose, onNavigate }: {
  automation: Automation;
  previous?: AutomationRun;
  initialStep?: string;
  onClose: () => void;
  onNavigate: (route: WebAppRoute) => void;
}) {
  const { config: { id, definition, source }, state: { activeRunId } } = automation;
  const [inputs, setInputs] = useState(() => initialInputs(definition.input, previous?.trace.inputs));
  const [step, setStep] = useState(initialStep ?? "");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>(() => createRestoredComposerAttachments(
    previous?.attachments?.filter((attachment) => Boolean(attachment.blobId || attachment.data)) ?? [],
  ));
  const attachmentControl = useRef<ImageAttachmentControlHandle>(null);
  const [processing, setProcessing] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [plan, setPlan] = useState<AutomationPlan>();
  const review = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (plan) review.current?.scrollIntoView({ block: "start" });
  }, [plan]);
  const [reuseChanged, setReuseChanged] = useState<string[]>([]);
  const prepared = useRef<RunAutomationRequest | null>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  const steps = new Map(definition.steps.map((item) => [item.id, item.name]));
  for (const item of previous?.trace.steps ?? []) {
    if (steps.has(item.stepId) && item.key !== item.stepId) steps.set(item.key, stepName(item));
  }
  const name = (key: string) => {
    const root = key.split(":")[0]!;
    return steps.get(key) ?? `${steps.get(root) ?? root}${key.slice(root.length)}`;
  };
  const canRun = (!step || steps.has(step)) && (!plan || (
    plan.revision === source.revision && !plan.unavailable.length && plan.changed.every((key) => reuseChanged.includes(key))
  ));
  const title = !previous ? "Run automation" : step ? "Run from a step" : "Start over";
  const action = step && !plan ? "Review plan" : activeRunId ? "Run alongside" : "Run";

  async function submit() {
    if (controller.current || processing || !canRun) return;
    const { signal } = controller.current = new AbortController();
    setPending(true);
    setFailure(undefined);
    try {
      const request = prepared.current ??= {
        attachments: await uploadComposerAttachments(automationExecutionPath(automation), attachments, { signal }),
        inputs, requestKey: crypto.randomUUID(),
        ...(step && previous ? { restart: { runId: previous.id, step } } : {}),
      };
      if (request.restart && !plan) {
        setPlan(await planAutomation(automation, request, signal));
        setReuseChanged([]);
        return;
      }
      const run = await runAutomation(automation, {
        ...request,
        ...(plan && request.restart ? { planToken: plan.token, restart: { ...request.restart, reuseChanged } } : {}),
      }, signal);
      if (!signal.aborted) onNavigate({
        view: "automation-run", automationId: id, runId: run.id, ...(step ? { step } : {}),
      });
    } catch (error) {
      if (signal.aborted) return;
      if (isApiErrorCode(error, "automation_plan_stale")) changeStep(step);
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      controller.current = null;
      setPending(false);
    }
  }

  function changeStep(key: string) {
    prepared.current = null;
    setStep(key);
    setPlan(undefined);
    setFailure(undefined);
  }

  return (
    <Modal isOpen onClose={() => { if (!pending) onClose(); }} title={title}>
      <form onSubmit={(event) => { event.preventDefault(); void submit(); }}
        className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
        <div>
          <p className="font-medium">{automation.config.name}</p>
          <p className="text-sm text-(--wapp-muted)">{sourceLabel(source)}</p>
          {previous && <p className="text-sm text-(--wapp-muted)">
            Previous · {formatDate(previous.createdAt)} · {sourceLabel(previous.configSnapshot.source)}
          </p>}
        </div>
        {activeRunId && <div className="flex flex-wrap items-center gap-1 text-sm">
          Another run is active.
          <Button type="button" size="sm" disabled={pending}
            onClick={() => onNavigate({ view: "automation-run", automationId: id, runId: activeRunId })}>View run</Button>
        </div>}
        {previous && <SelectField label="Restart point" value={step} fieldWidth="full" disabled={pending}
          onChange={(event) => changeStep(event.target.value)}>
          <option value="">Start over</option>
          {step && !steps.has(step) && <option value={step} disabled>Step unavailable</option>}
          {[...steps].map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </SelectField>}
        <fieldset className="min-w-0 space-y-4" hidden={Boolean(plan)} disabled={pending || Boolean(plan)}>
          {definition.input && <AutomationInputs schema={definition.input} value={inputs}
            onChange={(next) => { prepared.current = null; setInputs(next); }} />}
          <div>
            <Button type="button" icon={<PaperclipIcon />} onClick={() => attachmentControl.current?.openFilePicker()}>Attach files</Button>
            <ImageAttachmentControl ref={attachmentControl} attachments={attachments}
              onChange={(next) => { prepared.current = null; setAttachments(next); }}
              disabled={pending || Boolean(plan)} onProcessingChange={setProcessing} />
          </div>
        </fieldset>
        {plan && <div ref={review} className="space-y-3">
          {plan.revision !== source.revision && <ErrorState description="The files changed. Review the plan again." />}
          {definition.steps.length > 1 && <AutomationGraph definition={definition} plan={plan} />}
          <details open={definition.steps.length === 1}>
            <summary className="cursor-pointer py-2">Plan by step</summary>
            <dl className="space-y-1 text-sm">
              {([["Reuse", plan.reuse.filter(key => !plan.changed.includes(key))], ["Run again", plan.execute],
                ["Confirm reuse", plan.changed], ["Unavailable", plan.unavailable]] as const)
                .map(([label, keys]) => <div key={label}>
                  <dt className="inline font-semibold">{label}: </dt><dd className="inline">{keys.map(name).join(", ") || "None"}</dd>
                </div>)}
            </dl>
          </details>
          {[...new Set([...plan.unavailable, ...plan.changed])].map((key) => (
            <div key={key} className="space-y-1">
              <p className="font-medium">{name(key)}</p>
              {plan.changed.includes(key) && <DataValue label="Previous output"
                value={previous?.trace.steps.find(item => item.key === key)?.output} />}
              <div className="flex flex-wrap items-center justify-between gap-2">
                {!plan.unavailable.includes(key) && <CheckboxField label="Use previous result" disabled={pending}
                  checked={reuseChanged.includes(key)} onChange={(event) => setReuseChanged(event.target.checked
                    ? [...reuseChanged, key] : reuseChanged.filter((item) => item !== key))} />}
                <Button type="button" size="sm" disabled={pending} onClick={() => changeStep(key)}>Run from here</Button>
              </div>
            </div>
          ))}
          <Button type="button" size="sm" disabled={pending} onClick={() => changeStep(step)}>Change inputs</Button>
        </div>}
        {previous && <p className="text-sm">Running steps again can repeat external actions, including sending messages.</p>}
        {failure && <ErrorState description={failure} />}
        <FormActions>
          <Button type="button" disabled={pending} onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={pending} disabled={!canRun || processing || pending}>{action}</Button>
        </FormActions>
      </form>
    </Modal>
  );
}
