/** SVG icons used in the server settings form. */
import { CloseIcon, OutlineIcon, PreviewIcon } from "../common/Icons";

export function CheckIcon({ className }: { className?: string }) {
  return (
    <OutlineIcon className={className ?? "size-4"}>
      <path d="M4 12l5 5L20 6" />
    </OutlineIcon>
  );
}

export function XIcon({ className }: { className?: string }) {
  return <CloseIcon size={className} />;
}

export function EyeIcon({ className }: { className?: string }) {
  return <PreviewIcon size={className} />;
}

export function EyeOffIcon({ className }: { className?: string }) {
  return (
    <OutlineIcon className={className ?? "size-4"}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12c1.292 4.338 5.31 7.5 10.066 7.5.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88" />
    </OutlineIcon>
  );
}
