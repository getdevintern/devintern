import { ExternalLink } from "lucide-react";

/** Link to the pull request on its code host. */
export function HostLink({ href }: { href: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="ref-link">
      Open on the code host
      <ExternalLink className="size-3.5" aria-hidden="true" />
    </a>
  );
}
