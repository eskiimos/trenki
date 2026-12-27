import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAuthUser } from '@/lib/coach/guards';
import { getPaywallMode } from '@/lib/settings';
import { isPaywalled } from '@/lib/paywall';
import { rateLimit } from '@/lib/coach/rate-limit';
import {
  TrainingGoal,
  EnergyState,
  AgeGroup,
  WorkoutStatus,
} from '@/generated/prisma';
import {
  GOAL_TO_MUSCLE_GROUPS,
  GOAL_TO_LOAD_TYPES,
  getRPERange,
  getWorkoutStructure,
  applyAgeModifiers,
  getComplexityLevel,
  getAllowedComplexityLevels,
} from '@/lib/training-algorithm-v3';
import { createParentWorkout } from '@/lib/training/parent-workout';
import type { Prisma } from '@/generated/prisma';
import { buildWorkout } from '@/lib/training/build-workout';

/**
 * АЛГОРИТМ ТРЕНЬКИ 2.0 - ГЕНЕРАЦИЯ ТРЕНИРОВОК
 * 
 * POST /api/training/generate-v3
 * 
 * Body: {
 *   goal: TrainingGoal,
 *   energyState: EnergyState,
 * }
 * Auth: httpOnly session cookie (userId берётся из неё)
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthUser(request);
    if ('response' in auth) return auth.response;

    // Античит-бэкстоп (лига): жёсткий cap генераций в сутки НЕЗАВИСИМО от
    // paywall-режима — прежняя квота 1/нед живёт только при активном paywall и
    // при mode=off была мёртвой, оставляя «принтер сессий» для XP-фарма.
    // 10/день честному юзеру не мешает никогда. In-memory (сброс при деплое) —
    // приемлемо: это backstop, а не бухгалтерия. Чит-аккаунты (админ/тестер)
    // байпасят cap — чтобы тестировать геймификацию без ожидания суток.
    const isCheatAccount = auth.user.isAdmin === true || auth.user.isTester === true;
    if (!isCheatAccount) {
      const genRl = rateLimit(`gen-v3:${auth.user.id}`, 10, 24 * 60 * 60 * 1000);
      if (!genRl.ok) {
        return NextResponse.json(
          { error: 'Слишком много тренировок за день — продолжи завтра' },
          { status: 429 },
        );
      }
    }

    // Генерация ИИ-тренировок — только по подписке (Sprint 4: «генерации только
    // с подпиской»). Когда paywall активен для этого юзера (FREE без премиума) —
    // генерация закрыта полностью, FREE-юзеру доступен только «урок недели».
    // Премиум и триал (isPaywalled=false) генерят без ограничений; в mode='off'
    // paywall выключен для всех, как раньше.
    const mode = await getPaywallMode();
    if (isPaywalled(auth.user, mode)) {
      return NextResponse.json(
        { error: 'Subscription required', code: 'SUBSCRIPTION_REQUIRED', reason: 'premium_only' },
        { status: 402 },
      );
    }

    const { goal, energyState, replacesCycleSessionId, parentTaskId } = await request.json();

    if (parentTaskId != null && (typeof parentTaskId !== 'string' || !parentTaskId || replacesCycleSessionId)) {
      return NextResponse.json({ error: 'Некорректное задание' }, { status: 400 });
    }
    if (!goal || !energyState) {
      return NextResponse.json(
        { error: 'goal и energyState обязательны' },
        { status: 400 }
      );
    }

    // C-4: быстрая тренировка вместо циклового дня. Раньше клиент закрывал день
    // отдельным вызовом close-day СРАЗУ после генерации — день считался
    // выполненным авансом, даже если быструю бросили. Теперь связь пишется в
    // сессию, а закрывает день сервер при её ЗАВЕРШЕНИИ (/api/training/complete).
    // Невалидная ссылка не роняет генерацию — просто игнорируется.
    let closesCycleSessionId: string | null = null;
    if (typeof replacesCycleSessionId === 'string' && replacesCycleSessionId) {
      const cycleSession = await prisma.workoutSession.findUnique({
        where: { id: replacesCycleSessionId },
        select: {
          userId: true,
          status: true,
          microcycleDay: {
            select: { dayOfWeek: true, microcycle: { select: { weekStartDate: true } } },
          },
        },
      });
      if (
        cycleSession &&
        cycleSession.userId === auth.user.id &&
        cycleSession.microcycleDay && // только цикловые дни, не произвольные сессии
        cycleSession.status !== WorkoutStatus.COMPLETED &&
        cycleSession.status !== WorkoutStatus.PARTIAL
      ) {
        // Античит (как в close-day): закрыть можно только НАСТУПИВШИЙ день —
        // иначе одна подмена закрывала бы будущие дни недели.
        const dayDate = new Date(cycleSession.microcycleDay.microcycle.weekStartDate);
        dayDate.setDate(dayDate.getDate() + (cycleSession.microcycleDay.dayOfWeek - 1));
        dayDate.setHours(0, 0, 0, 0);
        const todayEnd = new Date();
        todayEnd.setHours(23, 59, 59, 999);
        if (dayDate.getTime() <= todayEnd.getTime()) {
          closesCycleSessionId = replacesCycleSessionId;
        }
      }
    }

    const user = await prisma.user.findUnique({
      where: { id: auth.user.id },
      include: { profile: true },
    });

    if (!user || !user.profile) {
      return NextResponse.json(
        {
          error: 'Профиль не найден. Пройдите онбординг.',
          redirectTo: '/onboarding/characteristics',
        },
        { status: 404 }
      );
    }

    const profile = user.profile;

    // Определяем уровень сложности на основе потенциала
    const complexityLevel = getComplexityLevel(profile.potential);
    const allowedComplexityLevels = getAllowedComplexityLevels(
      complexityLevel,
      energyState as EnergyState
    );

    console.log('📊 Уровень спортсмена:', {
      potential: profile.potential,
      complexity: complexityLevel,
      allowedLevels: allowedComplexityLevels,
    });

    // Определяем структуру тренировки (количество модулей)
    const structure = getWorkoutStructure(
      energyState as EnergyState,
      profile.potential
    );


    // Определяем диапазон RPE
    const rpeRange = getRPERange(
      energyState as EnergyState,
      profile.potential,
      profile.ageGroup as AgeGroup | undefined
    );


    // Получаем направления и типы нагрузки из матриц
    const muscleGroups = GOAL_TO_MUSCLE_GROUPS[goal as TrainingGoal];
    let loadTypes = GOAL_TO_LOAD_TYPES[goal as TrainingGoal];

    // Применяем возрастные модификаторы
    loadTypes.fitness = applyAgeModifiers(
      loadTypes.fitness,
      profile.ageGroup as AgeGroup | undefined
    );
    loadTypes.technique = applyAgeModifiers(
      loadTypes.technique,
      profile.ageGroup as AgeGroup | undefined
    );


    // Собираем тренировку
    const workout = await buildWorkout({
      userId: user.id,
      goal: goal as TrainingGoal,
      energyState: energyState as EnergyState,
      structure,
      muscleGroups,
      loadTypes,
      rpeRange,
      complexityLevels: allowedComplexityLevels,
      ageGroup: profile.ageGroup as AgeGroup | undefined,
    });

    if (!workout.modules || workout.modules.length === 0) {
      return NextResponse.json(
        {
          error: 'Не найдены подходящие модули для тренировки',
          suggestion: 'Попробуйте другую цель или добавьте больше контента',
          missingModules: workout.missingModules,
        },
        { status: 404 }
      );
    }

    // Сохраняем тренировку в БД
    const sessionData: Prisma.WorkoutSessionUncheckedCreateInput = {
      userId: user.id,
      targetDuration: workout.totalDuration / 60, // в минутах
      targetRPE: (rpeRange.min + rpeRange.max) / 2,
      loadDirection: 'MEDIUM', // можно убрать или сделать опциональным
      status: WorkoutStatus.PENDING,
      totalVideos: workout.modules.length,
      currentVideoIndex: 0,
      // Параметры сборки — для названия в истории и избранном
      goal: goal as TrainingGoal,
      energyState: energyState as EnergyState,
      // Замена циклового дня: закроется при завершении этой быстрой
      closesCycleSessionId,
      videos: {
        create: workout.modules.map((module: any, index: number) => ({
          videoId: module.id,
          order: index,
          completed: false,
        })),
      },
    };
    const workoutSession = parentTaskId
      ? await prisma.$transaction(tx => createParentWorkout(
          tx, parentTaskId, user.id, goal, user.timezone, sessionData,
        ))
      : await prisma.workoutSession.create({ data: sessionData });
    if (!workoutSession) {
      return NextResponse.json({ error: 'Задание недоступно. Обнови список заданий.' }, { status: 409 });
    }
    if ('resumed' in workoutSession && workoutSession.resumed) {
      return NextResponse.json({ success: true, workoutId: workoutSession.id, resumed: true });
    }

    // Обновляем lastGoals в профиле (п.11 - отслеживание разнообразия)
    const previousGoals = profile.lastGoals || [];
    const lastGoals = [goal, ...previousGoals].slice(0, 3);
    await prisma.profile.update({
      where: { id: profile.id },
      data: { lastGoals },
    });

    const isRepeatedGoal =
      previousGoals.length >= 2 &&
      previousGoals.slice(0, 2).every((g) => g === goal);


    return NextResponse.json({
      success: true,
      workoutId: workoutSession.id,
      workout: {
        id: workoutSession.id,
        ...workout,
      },
      meta: {
        goal,
        energyState,
        complexity: complexityLevel,
        rpeRange,
        structure,
        diversityWarning: isRepeatedGoal
          ? 'Вы выбирали одну и ту же цель последние 3 тренировки. Попробуйте смежную цель для баланса.'
          : null,
      },
    });
  } catch (error: any) {
    console.error('❌ Ошибка генерации тренировки:', error);
    return NextResponse.json(
      {
        error: 'Не удалось сгенерировать тренировку',
      },
      { status: 500 }
    );
  }
}

// buildWorkout и formatModule вынесены в @/lib/training/build-workout
