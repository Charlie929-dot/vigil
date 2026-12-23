import type { LocalGuardianConfig } from '../types';

export const defaultGuardianConfig: LocalGuardianConfig = {
  enabled: false,
  dailyMinutes: 30,
  backgroundService: false,
  companionEnabled: false,
  companionPort: 47829,
};
