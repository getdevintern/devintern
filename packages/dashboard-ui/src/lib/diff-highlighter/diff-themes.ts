/** The only highlighter themes bundled: one per dashboard color scheme. */
export const themes = {
  "pierre-dark": () => import("@pierre/highlights/themes/pierre-dark"),
  "pierre-light": () => import("@pierre/highlights/themes/pierre-light"),
};
