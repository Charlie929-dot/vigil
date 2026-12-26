import type { LocalGuardianConfig } from '../types';
import { GUARDIAN_DAILY_DEFAULT_MINUTES } from '../../server/limits.js';

export const defaultGuardianConfig: LocalGuardianConfig = {
  enabled: false,
  dailyMinutes: GUARDIAN_DAILY_DEFAULT_MINUTES,
  backgroundService: false,
  companionEnabled: false,
  companionPort: 47829,
};
