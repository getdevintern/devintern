/**
 * Build-time stand-in for the Shiki backend of `@pierre/diffs`, which the
 * dashboard never selects (see `slimDiffHighlighter` in `vite.config.ts`).
 */
export const bundledLanguages = {};
export const themes = { getTheme: () => undefined };
function notBundled(): never {
  throw new Error("The Shiki highlighter is not bundled");
}
export function createJavaScriptRegexEngine(): never {
  return notBundled();
}
export function createOnigurumaEngine(): never {
  return notBundled();
}
