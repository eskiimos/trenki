import { useCallback, useRef, useState } from 'react';
import { advanceTrainingRecovery, createTrainingRecovery, resetTrainingRecovery, type TrainingPauseReason, type TrainingRecovery } from '@/lib/pose/training-guard';
import type { AssessmentSettings } from '@/lib/pose/assessment-settings';

export function useTrainingRecovery() {
  const recovery = useRef<TrainingRecovery | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [recoveryCountdown, setRecoveryCountdown] = useState<number | null>(null);

  const cancelRecovery = useCallback(() => {
    recovery.current = null;
    setRecovering(false);
    setRecoveryCountdown(null);
  }, []);

  function waitForRecovery(reason: TrainingPauseReason, frame: number[]) {
    recovery.current = createTrainingRecovery(reason, frame);
    setRecovering(true);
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
    setRecoveryCountdown(countdown);
    return false;
  }

  return { recovering, recoveryCountdown, cancelRecovery, resetRecoveryCountdown, waitForRecovery, recovered };
}
