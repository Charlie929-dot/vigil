export function shouldDismissModalOnEscape(input: {
  key: string;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  isTopmost: boolean;
  nativeDialogOpen: boolean;
  canClose: boolean;
}): boolean {
  return input.key === 'Escape' &&
    !input.isComposing &&
    !input.defaultPrevented &&
    input.isTopmost &&
    !input.nativeDialogOpen &&
    input.canClose;
}
