import { useEffect, useEffectEvent, useId, useState } from "react";

import { SearchField } from "@/components/SearchField";
import { MAX_RUN_SEARCH_LENGTH } from "@/lib/run-search";

/** Pause in typing after which the term is searched. */
export const SEARCH_DEBOUNCE_MS = 300;

/**
 * Runs search box. Keeps what is being typed locally and reports the trimmed
 * term after a pause, on Enter, or when focus leaves (so opening a run right
 * after typing still keeps the term in the list's URL).
 */
export function RunSearchField({
  term,
  onSearch,
}: {
  /** The term being searched; "" for none. */
  term: string;
  onSearch: (term: string) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(term);
  const [shownTerm, setShownTerm] = useState(term);
  // The term changed elsewhere (Back, the Runs link, "Clear search"): show it,
  // unless it is the echo of what was typed here.
  if (term !== shownTerm) {
    setShownTerm(term);
    if (draft.trim() !== term) setDraft(term);
  }

  const commit = (value: string) => {
    if (value.trim() !== term) onSearch(value.trim());
  };
  const commitAfterPause = useEffectEvent(commit);
  useEffect(() => {
    const timer = setTimeout(() => commitAfterPause(draft), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [draft]);

  return (
    <div className="runs-search">
      <label htmlFor={id} className="text-[0.8125rem] text-subtle-foreground">
        Search
      </label>
      <SearchField
        id={id}
        value={draft}
        onChange={setDraft}
        onClear={() => {
          setDraft("");
          commit("");
        }}
        onBlur={() => commit(draft)}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit(draft);
        }}
        maxLength={MAX_RUN_SEARCH_LENGTH}
        placeholder="Ticket, PR, title, repo, automation, branch"
        title="Matches part of a ticket key, title, repository, automation, or branch, or a whole PR number such as #1222"
        autoComplete="off"
        spellCheck={false}
      />
    </div>
  );
}
