import { useId } from "react";
import { Button, SelectField, useLiveQuery } from "@pablozaiden/webapp/web";
import type { Workspace } from "@/shared";
import type { ChatRepositoryBaseSelection, WorkspaceRepository } from "@/shared/repository-group";
import { apiRequest } from "../../lib/api-client";

export function useWorkspaceRepositories(workspace?: Pick<Workspace, "id" | "directory" | "workspaceType"> | null, enabled = true) {
  const id = workspace?.id;
  return useLiveQuery<WorkspaceRepository[]>({
    enabled: enabled && workspace?.workspaceType === "multi-git",
    deps: [id, workspace?.directory],
    load: (signal) => apiRequest(`/api/git/repositories?${new URLSearchParams({ workspaceId: id ?? "" })}`, {
      signal,
      action: "Discover workspace repositories",
    }),
  });
}

function branchLabel(ref: string) {
  return ref.replace(/^refs\/(?:heads|remotes)\//, "");
}

export function RepositoryBaseFields({ workspace, value, onChange, preferences = false, directBranch }: {
  workspace: Workspace;
  value: ChatRepositoryBaseSelection[];
  onChange: (value: ChatRepositoryBaseSelection[]) => void;
  preferences?: boolean;
  directBranch?: {
    supported: boolean;
    checking: boolean;
    hostKnown: boolean;
    onRecheck: () => void;
  };
}) {
  const id = useId();
  const query = useWorkspaceRepositories(workspace);
  const repositories = query.data ?? [];
  return (
    <div className="space-y-3">
      {query.error ? <p role="alert">Could not discover repositories: {String(query.error)}</p> : null}
      {!query.error && query.loading && !query.data ? <p role="status">Finding repositories…</p> : null}
      {query.data?.length === 0 ? <p>No Git repositories found.</p> : null}
      {repositories.map((repository, index) => {
        const selected = value.find((base) => base.repository === repository.name && (!base.identity || base.identity === repository.identity));
        const inherited = preferences
          ? undefined
          : workspace.repositoryBases?.find((base) => base.repository === repository.name && base.identity === repository.identity);
        const inheritedRef = inherited?.ref ?? repository.defaultRef;
        const ref = selected?.ref ?? "";
        const effectiveRef = ref || inheritedRef || "";
        const useSelectedBranch = Boolean(directBranch && selected?.useSelectedBranch);
        const directDisabled = !directBranch
          || directBranch.checking
          || (!useSelectedBranch && (!directBranch.supported || !effectiveRef));
        return (
          <div key={repository.name} className="space-y-2">
            <SelectField id={`${id}-${index}`} label={repository.name} value={ref}
              onChange={(event) => {
                const next = event.currentTarget.value;
                const other = value.filter((base) => base.repository !== repository.name);
                onChange(next
                  ? [...other, {
                    repository: repository.name,
                    identity: repository.identity,
                    ref: next,
                    ...(useSelectedBranch ? { useSelectedBranch: true } : {}),
                  }]
                  : other);
              }}>
              <option value="">{inheritedRef ? `Inherit (${branchLabel(inheritedRef)})` : "Inherit (no default branch found)"}</option>
              {ref && !repository.refs.includes(ref) ? <option value={ref}>{branchLabel(ref)} (unavailable)</option> : null}
              {repository.refs.map((branch) => (
                <option key={branch} value={branch}>
                  {branchLabel(branch)} ({branch.startsWith("refs/heads/") ? "local" : "remote"})
                </option>
              ))}
            </SelectField>
            {directBranch ? (
              <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                <input
                  type="checkbox"
                  checked={useSelectedBranch}
                  disabled={directDisabled}
                  onChange={(event) => {
                    const checked = event.currentTarget.checked;
                    const other = value.filter((base) => base.repository !== repository.name);
                    if (checked) {
                      if (!effectiveRef) return;
                      onChange([...other, {
                        repository: repository.name,
                        identity: repository.identity,
                        ref: effectiveRef,
                        useSelectedBranch: true,
                      }]);
                    } else if (ref) {
                      onChange([...other, {
                        repository: repository.name,
                        identity: repository.identity,
                        ref,
                      }]);
                    } else {
                      onChange(other);
                    }
                  }}
                  className="h-4 w-4 rounded border-gray-300 text-gray-700 focus:ring-gray-500 disabled:opacity-60 dark:border-gray-600 dark:bg-neutral-700"
                />
                <span>Use selected branch directly</span>
              </label>
            ) : null}
          </div>
        );
      })}
      {directBranch && !directBranch.supported && repositories.length > 0 ? (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {directBranch.checking
            ? "Checking execution host support..."
            : directBranch.hostKnown
              ? "Update the execution host worker to support managed worktrees v3."
              : "Unable to verify execution host support."}
          {!directBranch.checking ? (
            <button
              type="button"
              onClick={directBranch.onRecheck}
              className="ml-2 underline"
            >
              Recheck
            </button>
          ) : null}
        </p>
      ) : null}
      {query.data && value.some((base) => !repositories.some((repo) => repo.name === base.repository && (!base.identity || repo.identity === base.identity)))
        ? <Button type="button" onClick={() => onChange(value.filter((base) => repositories.some((repo) =>
          repo.name === base.repository && (!base.identity || repo.identity === base.identity))))}>Remove unavailable selections</Button>
        : null}
      <Button type="button" onClick={() => void query.refresh()} loading={query.loading}>Refresh repositories</Button>
    </div>
  );
}
