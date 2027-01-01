/** Editing a control's look must not dismiss the menu or popover that contains that control. */
export function inThemeTools(target: EventTarget | null) {
  return target instanceof Element && !!target.closest('.theme-tools');
}
