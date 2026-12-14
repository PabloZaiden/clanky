export function BackBar({
  label,
  onBack,
}: {
  label: string;
  onBack?: () => void;
}) {
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-3 px-3 py-1 text-xs text-gray-500 dark:text-gray-400 sm:px-4">
      <button
        type="button"
        className="shrink-0 py-1 underline decoration-dotted underline-offset-2 hover:text-gray-900 dark:hover:text-gray-100"
        onClick={onBack}
      >
        {label}
      </button>
    </div>
  );
}
