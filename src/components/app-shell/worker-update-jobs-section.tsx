import { memo, useState } from "react";
import type { WebAppRoute } from "@pablozaiden/webapp/web";
import { ConfirmModal, useToast } from "@pablozaiden/webapp/web";
import { DestinationIcon, DestinationSection } from "./destination-section";
import { SmoothDataList, SmoothSectionPresence } from "./smooth-list";
import { isWorkerUpdateJobTerminal, type WorkerUpdateJob } from "@/shared/worker-update";
import type { DismissAllWorkerUpdateJobsResult } from "../../hooks/useWorkerUpdateJobs";
import {
  Button,
  getWorkerUpdateStatusBadgeVariant,
  getWorkerUpdateStatusLabel,
} from "../common";
import { getWorkerUpdateWorkerName } from "../worker-update/presentation";
import { JobListRow } from "../job-list-row";

export const WorkerUpdateJobsSection = memo(function WorkerUpdateJobsSection({
  jobs,
  onNavigate,
  onDismissAll,
  dismissingAll,
}: {
  jobs: WorkerUpdateJob[];
  onNavigate: (route: WebAppRoute) => void;
  onDismissAll: () => Promise<DismissAllWorkerUpdateJobsResult>;
  dismissingAll: boolean;
}) {
  const toast = useToast();
  const [dismissConfirmOpen, setDismissConfirmOpen] = useState(false);
  const hasTerminalJobs = jobs.some((job) => isWorkerUpdateJobTerminal(job.state.status));

  async function handleDismissAll(): Promise<void> {
    try {
      const result = await onDismissAll();
      setDismissConfirmOpen(false);
      if (result.failedJobIds.length > 0) {
        const message = `Dismissed ${result.dismissedJobIds.length} worker update job${
          result.dismissedJobIds.length === 1 ? "" : "s"
        }`;
        toast.error(`${message}, but ${result.failedJobIds.length} could not be dismissed.`);
      }
    } catch (error) {
      toast.error(String(error));
    }
  }

  return (
    <>
      <SmoothSectionPresence show={jobs.length > 0}>
        <DestinationSection
          title="Worker updates"
          icon={<DestinationIcon name="history" />}
          actions={hasTerminalJobs ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              loading={dismissingAll}
              onClick={() => setDismissConfirmOpen(true)}
            >
              Dismiss all
            </Button>
          ) : null}
        >
          <SmoothDataList>
            {jobs.map((job) => (
              <JobListRow
                key={job.config.id}
                title={getWorkerUpdateWorkerName(job)}
                timestamp={job.state.updatedAt}
                status={getWorkerUpdateStatusLabel(job.state.status)}
                statusVariant={getWorkerUpdateStatusBadgeVariant(job.state.status)}
                onClick={() => onNavigate({
                  view: "worker-update-job",
                  workerUpdateJobId: job.config.id,
                })}
              />
            ))}
          </SmoothDataList>
        </DestinationSection>
      </SmoothSectionPresence>
      <ConfirmModal
        isOpen={dismissConfirmOpen}
        onClose={() => {
          if (!dismissingAll) {
            setDismissConfirmOpen(false);
          }
        }}
        onConfirm={() => void handleDismissAll()}
        title="Dismiss terminal worker update jobs?"
        message="Permanently delete finished worker update jobs and their logs?"
        confirmLabel="Dismiss all"
        loading={dismissingAll}
        variant="danger"
      />
    </>
  );
});
