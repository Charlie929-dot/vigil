import { copyBrowserText, inTour } from './tourFrame';

export async function copyGoalText(text: string): Promise<void> {
  if (!inTour && window.vigilDesktop?.copyText) return window.vigilDesktop.copyText(text);
  return copyBrowserText(text);
}
