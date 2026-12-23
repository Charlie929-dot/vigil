import type { LocalGuardianConfig } from '../types';

const localUrl = 'http://127.0.0.1:11434/v1/chat/completions';
export const defaultGuardianConfig: LocalGuardianConfig = {
  enabled: false,
  url: localUrl,
  model: '',
  dailyMinutes: 30,
  backgroundService: false,
  companionEnabled: false,
  companionPort: 47829,
  windowEvidence: { enabled: false, url: localUrl, model: '' },
};
