import type { ReactNode } from "react";
import { ExternalLink } from "lucide-react";

/** A link to a pull request on its code host. */
export function PrLink({ url, children }: { url: string; children: ReactNode }) {
  return (
    <a
      className="inline-flex items-center gap-1 font-medium text-primary"
      href={url}
      target="_blank"
      rel="noreferrer"
    >
      {children} <ExternalLink className="size-3" aria-hidden="true" />
    </a>
  );
}
