import { useCallback, useRef, useState } from 'react';
import { advanceTrainingRecovery, createTrainingRecovery, resetTrainingRecovery, type TrainingPauseReason, type TrainingRecovery } from '@/lib/pose/training-guard';
import type { AssessmentSettings } from '@/lib/pose/assessment-settings';

export function useTrainingRecovery() {
  const recovery = useRef<TrainingRecovery | null>(null);
  const [recoveryReason, setRecoveryReason] = useState<TrainingPauseReason | null>(null);
  const [recoveryCountdown, setRecoveryCountdown] = useState<number | null>(null);

  const cancelRecovery = useCallback(() => {
    recovery.current = null;
    setRecoveryReason(null);
    setRecoveryCountdown(null);
  }, []);

  function waitForRecovery(reason: TrainingPauseReason, frame: number[]) {
    recovery.current = createTrainingRecovery(reason, frame);
    setRecoveryReason(reason);
    setRecoveryCountdown(null);
  }

  const resetRecoveryCountdown = useCallback(() => {
    if (!recovery.current) return;
    resetTrainingRecovery(recovery.current);
    setRecoveryCountdown(null);
  }, []);

  function recovered(frame: number[], timestampMs: number, settings: AssessmentSettings, side: 'same' | 'opposite') {
    if (!recovery.current) return false;
    const countdown = advanceTrainingRecovery(recovery.current, frame, timestampMs, settings, side);
    if (countdown === 0) {
      cancelRecovery();
      return true;
    }
    setRecoveryReason(recovery.current.reason);
    setRecoveryCountdown(countdown);
    return false;
  }

  return { recovering: recoveryReason !== null, recoveryReason, recoveryCountdown, cancelRecovery, resetRecoveryCountdown, waitForRecovery, recovered };
}
