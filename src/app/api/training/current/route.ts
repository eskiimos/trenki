import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { WorkoutStatus, MicrocycleStatus } from '@/generated/prisma';
import { requireAuthUser } from '@/lib/coach/guards';
import { macrocycleWeekLabel, storedDayPlans } from '@/lib/microcycle/stored-plan';
import { resolveVideoUrl } from '@/lib/s3';
import { pickTodayReminder } from '@/lib/training/today-reminder';
import { hasWorkoutActivitySince, nextWorkoutDayStart, workoutActivitySince, workoutDayStart } from '@/lib/training/resume-day';

const DAY_MS = 24 * 60 * 60 * 1000;

const WORKOUT_INCLUDE = {
  videos: {
    include: {
      video: { include: { trainer: true } },
    },
    orderBy: { order: 'asc' as const },
  },
  microcycleDay: { include: { microcycle: { include: { days: true } } } },
  assignment: { select: { id: true } },
};

/**
 * PENDING-сессия сегодняшнего дня активного микроцикла.
 * «Сегодня» считаем в UTC-днях — в ТОЙ ЖЕ системе координат, что хранимый
 * якорь weekStartDate (UTC-полночь, см. week-start.ts и todayCycleDayIndex в
 * offer.ts). Смешение с МСК давало бы другой «сегодняшний» день, чем остальные
 * точки входа.
 */
async function findTodayCycleSessionId(userId: string): Promise<string | null> {
  const todayIdx = Math.floor(Date.now() / DAY_MS);
  const activeDays = await prisma.microcycleDay.findMany({
    where: {
      workoutSessionId: { not: null },
      microcycle: { userId, status: { not: MicrocycleStatus.ARCHIVED } },
      workoutSession: { status: WorkoutStatus.PENDING },
    },
    select: {
      dayOfWeek: true,
      workoutSessionId: true,
      microcycle: { select: { weekStartDate: true } },
    },
  });
  const todays = activeDays.find(
    (d) =>
      Math.floor((d.microcycle.weekStartDate.getTime() + (d.dayOfWeek - 1) * DAY_MS) / DAY_MS) ===
      todayIdx,
  );
  return todays?.workoutSessionId ?? null;
}

/** Напоминание на главной показывает только сегодняшние занятия. */
async function findTodayReminderSessionId(userId: string, now: Date, dayStart: Date, tz: string | null) {
  const started = await prisma.workoutSession.findFirst({
    where: { userId, status: WorkoutStatus.IN_PROGRESS, ...workoutActivitySince(dayStart) },
    select: { id: true },
    orderBy: [{ updatedAt: 'desc' }, { startedAt: 'desc' }],
  });
  if (started) return started.id;

  const [pending, todayCycleSessionId] = await Promise.all([
    prisma.workoutSession.findMany({
      where: { userId, status: WorkoutStatus.PENDING, createdAt: { gte: dayStart } },
      select: { id: true, createdAt: true, microcycleDay: { select: { id: true } } },
      orderBy: { createdAt: 'desc' },
    }),
    findTodayCycleSessionId(userId),
  ]);
  return pickTodayReminder(
    {
      inProgress: [],
      todayCycleSessionId,
      pending: pending.map((s) => ({ id: s.id, createdAt: s.createdAt, isCycleDay: !!s.microcycleDay })),
    },
    now,
    tz,
  );
}

/**
 * GET /api/training/current[?workoutId=xxx][?scope=today|quick]
 * Получает активную тренировку текущего пользователя (или конкретную по workoutId).
 * scope=today — для напоминания на главной: только сегодняшняя, без записей в БД.
 * Auth: httpOnly session cookie.
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await requireAuthUser(request);
    if ('response' in auth) return auth.response;
    const userId = auth.user.id;

    const workoutId = request.nextUrl.searchParams.get('workoutId');
    const scope = request.nextUrl.searchParams.get('scope');
    const now = new Date();
    const timezone = auth.user.timezone || 'Europe/Moscow';
    const dayStart = workoutDayStart(now, timezone);
    const refreshAt = scope === 'quick' || scope === 'today' ? nextWorkoutDayStart(now, timezone) : undefined;

    if (!workoutId && scope === 'quick') {
      const workout = await prisma.workoutSession.findFirst({
        where: {
          userId,
          status: WorkoutStatus.IN_PROGRESS,
          coachId: null,
          assignment: { is: null },
          microcycleDay: { is: null },
          synthetic: false,
          ...workoutActivitySince(dayStart),
        },
        orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      });
      return NextResponse.json({ workout, refreshAt });
    }

    let workout = workoutId
      ? await prisma.workoutSession.findUnique({ where: { id: workoutId }, include: WORKOUT_INCLUDE })
      : null;

    // Явный ID никогда не подменяем другой тренировкой.
    if (workoutId && workout?.userId !== userId) {
      return NextResponse.json({ workout: null }, { status: 404 });
    }

    if (!workout && !workoutId && scope === 'today') {
      const id = await findTodayReminderSessionId(userId, now, dayStart, timezone);
      workout = id ? await prisma.workoutSession.findUnique({ where: { id }, include: WORKOUT_INCLUDE }) : null;
    } else if (!workout) {
      // Фолбэк без workoutId. Раньше брали просто «самую свежую висящую»
      // (createdAt desc) — но у активного микроцикла 5 PENDING-сессий, созданных
      // одной транзакцией, и выпадала фактически произвольная (баг «назад →
      // рандомная тренировка»). Приоритет:
      //   1) реально НАЧАТАЯ (IN_PROGRESS) — человек к ней и возвращается;
      //   2) самая свежая PENDING, если она НЕ цикловая (осознанная быстрая,
      //      в т.ч. только что созданная замена дня — как раньше);
      //   3) если свежайшая — цикловая (их 5 с одинаковым createdAt):
      //      СЕГОДНЯШНИЙ день цикла, а не произвольный.
      const include = WORKOUT_INCLUDE;

      workout = await prisma.workoutSession.findFirst({
        where: { userId, status: WorkoutStatus.IN_PROGRESS, ...workoutActivitySince(dayStart) },
        include,
        orderBy: { startedAt: 'desc' },
      });

      if (!workout) {
        const freshest = await prisma.workoutSession.findFirst({
          where: { userId, status: WorkoutStatus.PENDING, createdAt: { gte: dayStart } },
          include,
          orderBy: { createdAt: 'desc' },
        });
        workout = freshest;

        if (!freshest || freshest.microcycleDay) {
          const todaysId = await findTodayCycleSessionId(userId);
          workout = todaysId ? await prisma.workoutSession.findUnique({ where: { id: todaysId }, include }) : null;
        }
      }
    }

    if (!workout) {
      return NextResponse.json({ workout: null, refreshAt });
    }

    let trainingGoal: string | null = null;
    let dayLabel: string | null = null;
    let weekLabel: string | null = null;
    const mday = workout.microcycleDay;
    if (mday) {
      const plan = storedDayPlans(mday.microcycle).find((p) => p.dayOfWeek === mday.dayOfWeek);
      trainingGoal = plan?.goal ?? null;
      dayLabel = plan?.label ?? null;
      weekLabel = macrocycleWeekLabel(mday.microcycle.macrocycleWeek);
    } else {
      const profile = await prisma.profile.findUnique({
        where: { userId: workout.userId },
        select: { lastGoals: true },
      });
      trainingGoal = profile?.lastGoals?.[0] ?? null;
    }

    const totalVideos = workout.totalVideos;
    const retainBetweenDays = Boolean(workout.coachId || workout.assignment);
    const isInProgress = workout.status === WorkoutStatus.IN_PROGRESS;
    const restartRequired = isInProgress && !retainBetweenDays && !hasWorkoutActivitySince(workout, dayStart);
    const completedVideos = restartRequired ? 0 : workout.videos.filter((v) => v.completed).length;
    const progress = totalVideos > 0 ? (completedVideos / totalVideos) * 100 : 0;

    return NextResponse.json({
      success: true,
      refreshAt,
      workout: {
        id: workout.id,
        status: workout.status,
        targetDuration: workout.targetDuration,
        targetRPE: workout.targetRPE,
        loadDirection: workout.loadDirection,
        currentVideoIndex: restartRequired ? 0 : workout.currentVideoIndex,
        canResume: isInProgress && !restartRequired,
        totalVideos: workout.totalVideos,
        progress: Math.round(progress),
        startedAt: workout.startedAt,
        createdAt: workout.createdAt,
        trainingGoal,
        dayLabel,
        weekLabel,
        // s3://-видео резолвим в presigned GET (auth уже проверен requireAuthUser
        // + ownership выше); Kinescope и прочие URL проходят как есть.
        modules: await Promise.all(workout.videos.map(async (wsVideo) => ({
          id: wsVideo.video.id,
          sessionVideoId: wsVideo.id,
          title: wsVideo.video.title,
          description: wsVideo.video.description,
          moduleType: wsVideo.video.moduleType || null,
          loadType: wsVideo.video.loadType || null,
          duration: wsVideo.video.duration,
          rpeRange: `${wsVideo.video.rpeMin}-${wsVideo.video.rpeMax}`,
          videoUrl: await resolveVideoUrl(wsVideo.video.videoUrl),
          thumbnail: wsVideo.video.thumbnail,
          equipment: wsVideo.video.equipment || [],
          trainer: {
            id: wsVideo.video.trainer.id,
            name: wsVideo.video.trainer.name,
            lastName: wsVideo.video.trainer.lastName,
          },
          order: wsVideo.order,
          completed: !restartRequired && wsVideo.completed,
          skipped: !restartRequired && wsVideo.skipped,
          startedAt: restartRequired ? null : wsVideo.startedAt,
          completedAt: restartRequired ? null : wsVideo.completedAt,
          watchedDuration: !restartRequired && (
            retainBetweenDays || (wsVideo.positionSavedAt ?? wsVideo.startedAt ?? new Date(0)) >= dayStart
          ) ? wsVideo.watchedDuration : null,
        }))),
      },
    });
  } catch (error) {
    console.error('Ошибка получения текущей тренировки:', error);
    return NextResponse.json({ error: 'Ошибка сервера' }, { status: 500 });
  }
}

/**
 * PATCH /api/training/current
 * Обновляет статус текущей тренировки (начать/завершить).
 * DEPRECATED: используйте /api/training/update / /complete вместо этого.
 * Auth: httpOnly session cookie + проверка владения workoutId.
 */
export async function PATCH(request: NextRequest) {
  try {
    const auth = await requireAuthUser(request);
    if ('response' in auth) return auth.response;

    const body = await request.json();
    const { workoutId, action, videoId, actualRPE } = body;

    if (!workoutId) {
      return NextResponse.json({ error: 'workoutId обязателен' }, { status: 400 });
    }

    const owned = await prisma.workoutSession.findUnique({
      where: { id: workoutId },
      select: { userId: true },
    });
    if (!owned || owned.userId !== auth.user.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (action === 'start') {
      const workout = await prisma.workoutSession.update({
        where: { id: workoutId },
        data: { status: WorkoutStatus.IN_PROGRESS, startedAt: new Date() },
      });
      return NextResponse.json({ success: true, workout, message: 'Тренировка начата' });
    }

    // Античит-харднинг перед лигой (2026-08-07): мутирующие завершения в этом
    // DEPRECATED-роуте закрыты — клиент их не вызывает (проверено grep'ом), а
    // curl-фарм через них давал безлимитный XP в обход всех проверок и лимитов
    // /api/training/update и /api/training/complete. 410, как generate/generate-v2.
    if (action === 'completeVideo' || action === 'complete') {
      return NextResponse.json(
        { error: 'Этот способ завершения отключён. Используйте /api/training/update и /api/training/complete' },
        { status: 410 },
      );
    }

    if (action === 'skip') {
      const workout = await prisma.workoutSession.update({
        where: { id: workoutId },
        data: { status: WorkoutStatus.SKIPPED },
      });
      return NextResponse.json({ success: true, workout, message: 'Тренировка пропущена' });
    }

    return NextResponse.json({ error: 'Некорректное действие' }, { status: 400 });
  } catch (error) {
    console.error('Ошибка обновления тренировки:', error);
    return NextResponse.json({ error: 'Ошибка сервера' }, { status: 500 });
  }
}
