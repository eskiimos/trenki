import { useCallback, useRef, useState } from 'react';
import { canRecoverTraining, createTrainingRecovery, type TrainingPauseReason, type TrainingRecovery } from '@/lib/pose/training-guard';
import type { AssessmentSettings } from '@/lib/pose/assessment-settings';

export function useTrainingRecovery() {
  const recovery = useRef<TrainingRecovery | null>(null);
  const [recovering, setRecovering] = useState(false);

  const cancelRecovery = useCallback(() => {
    recovery.current = null;
    setRecovering(false);
  }, []);

  function waitForRecovery(reason: TrainingPauseReason, frame: number[]) {
    recovery.current = createTrainingRecovery(reason, frame);
    setRecovering(true);
  }

  function recovered(frame: number[], timestampMs: number, settings: AssessmentSettings, side: 'same' | 'opposite') {
    if (!recovery.current || !canRecoverTraining(recovery.current, frame, timestampMs, settings, side)) return false;
    cancelRecovery();
    return true;
  }

  return { recovering, cancelRecovery, waitForRecovery, recovered };
}
