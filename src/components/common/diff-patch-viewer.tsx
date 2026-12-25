/**
 * Renders Git diffs and apply_patch hunk content with lightweight line highlighting.
 */

export function DiffPatchViewer({ patch }: { patch: string }) {
  const lines = patch.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  let inGitHeader = patch.startsWith("--- ") && lines[1]?.startsWith("+++ ");

  return (
    <pre className="text-base font-mono overflow-x-auto bg-neutral-950 p-3 rounded-b">
      {lines.map((line, i) => {
        let className = "text-gray-400";
        if (line.startsWith("diff --git ")) {
          inGitHeader = true;
          className = "text-gray-500";
        } else if (line.startsWith("@@")) {
          inGitHeader = false;
          className = "text-gray-300";
        } else if (inGitHeader && (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("index "))) {
          className = "text-gray-500";
        } else if (line.startsWith("+")) {
          className = "text-green-400 bg-green-950/50";
        } else if (line.startsWith("-")) {
          className = "text-red-400 bg-red-950/50";
        } else if (line.startsWith("*** ")) {
          className = "text-sky-300";
        }
        return (
          <div key={i} className={className}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}
