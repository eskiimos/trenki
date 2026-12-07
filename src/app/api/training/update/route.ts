import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { WorkoutStatus } from '@/generated/prisma';
import { requireAuthUser } from '@/lib/coach/guards';
import { isWorkoutCheckpoint, checkpointCaptureDate } from '@/lib/training/workout-checkpoint';
import { workoutActivitySince, workoutDayStart } from '@/lib/training/resume-day';

/**
 * POST /api/training/update
 * Обновляет прогресс выполнения тренировки.
 * Auth: httpOnly session + проверка владения sessionId.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthUser(request);
    if ('response' in auth) return auth.response;

    const body = await request.json();
    const { sessionId, videoId, action, watchedDuration, actualRPE } = body;

    if (!sessionId) {
      return NextResponse.json(
        { error: 'sessionId обязателен' },
        { status: 400 }
      );
    }

    // Проверяем, что эта сессия принадлежит текущему пользователю
    const owner = await prisma.workoutSession.findUnique({
      where: { id: sessionId },
      select: { userId: true, status: true, coachId: true, assignment: { select: { id: true } } },
    });
    if (!owner || owner.userId !== auth.user.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Начать видео
    if (action === 'start' && videoId) {
      const playbackId = body.trackPlayback === true ? randomUUID() : null;
      const startedAt = new Date();
      const keepCoachProgress = Boolean(owner.coachId || owner.assignment);
      const dayStart = keepCoachProgress ? null : workoutDayStart(startedAt, auth.user.timezone);
      const row = await prisma.$transaction(async (tx) => {
        if (dayStart && owner.status === WorkoutStatus.IN_PROGRESS) {
          const stale = { id: sessionId, status: WorkoutStatus.IN_PROGRESS, NOT: workoutActivitySince(dayStart) };
          const expired = await tx.workoutSession.findFirst({
            where: stale,
            select: { videos: { orderBy: { order: 'asc' }, take: 1, select: { videoId: true } } },
          });
          if (expired) {
            const first = expired.videos[0]?.videoId;
            if (!first) return null;
            if (first !== videoId) return { restartVideoId: first };
            const reopened = await tx.workoutSession.updateMany({
              where: stale,
              data: { startedAt, currentVideoIndex: 0 },
            });
            if (reopened.count) {
              // До финализации ИИ-сессии её модули ещё не зачислены в XP.
              await tx.workoutSessionVideo.updateMany({
                where: { sessionId },
                data: {
                  completed: false, skipped: false, skippedAt: null, startedAt: null, completedAt: null,
                  watchedDuration: null, positionSavedAt: null, playbackId: null, positionSequence: 0, actualRPE: null,
                },
              });
            }
          }
        }

        // A previous page may have left before its keepalive request arrived.
        const pending = body.pendingCheckpoint;
        if (playbackId && isWorkoutCheckpoint(pending)) {
          const capturedAt = checkpointCaptureDate(pending, startedAt);
          if (!dayStart || !capturedAt || capturedAt >= dayStart) {
            await tx.workoutSessionVideo.updateMany({
              where: {
                sessionId, videoId, completed: false, skipped: false,
                playbackId: pending.playbackId, positionSequence: { lt: pending.positionSequence },
                session: { status: { in: [WorkoutStatus.PENDING, WorkoutStatus.IN_PROGRESS] } },
                ...(dayStart && !capturedAt ? { startedAt: { gte: dayStart } } : {}),
              },
              data: {
                watchedDuration: pending.watchedDuration,
                positionSequence: pending.positionSequence,
                positionSavedAt: capturedAt ?? startedAt,
              },
            });
          }
        }
        if (dayStart) {
          // The old timestamp stays in place until the previous day's checkpoint is cleared.
          await tx.workoutSessionVideo.updateMany({
            where: {
              sessionId, videoId, completed: false, skipped: false, watchedDuration: { not: null },
              OR: [
                { positionSavedAt: { lt: dayStart } },
                { positionSavedAt: null, OR: [{ startedAt: null }, { startedAt: { lt: dayStart } }] },
              ],
            },
            data: { watchedDuration: null, positionSavedAt: null },
          });
        }
        const module = await tx.workoutSessionVideo.updateMany({
          where: { sessionId, videoId },
          data: { startedAt, ...(playbackId ? { playbackId, positionSequence: 0 } : {}) },
        });
        if (!module.count) return null;
        const started = await tx.workoutSession.updateMany({
          where: { id: sessionId, status: WorkoutStatus.PENDING },
          data: { status: WorkoutStatus.IN_PROGRESS, startedAt },
        });
        if (!started.count && playbackId) {
          await tx.workoutSession.updateMany({
            where: { id: sessionId, status: WorkoutStatus.IN_PROGRESS },
            data: { updatedAt: startedAt },
          });
        }
        return tx.workoutSessionVideo.findUnique({
          where: { sessionId_videoId: { sessionId, videoId } },
          select: { watchedDuration: true, completed: true, skipped: true },
        });
      });
      if (!row) return NextResponse.json({ error: 'Модуль не найден' }, { status: 404 });
      if ('restartVideoId' in row) return NextResponse.json({ restartVideoId: row.restartVideoId });
      const resumeAt = !row.completed && !row.skipped ? row.watchedDuration ?? 0 : 0;

      return NextResponse.json({
        success: true,
        message: 'Видео начато',
        resumeAt,
        ...(playbackId ? { playbackId } : {}),
      });
    }

    // Завершить видео
    if (action === 'complete' && videoId) {

      // Отмечаем видео как завершенное
      const playbackId = typeof body.playbackId === 'string' ? body.playbackId : null;
      const updateResult = await prisma.workoutSessionVideo.updateMany({
        where: {
          sessionId, videoId,
          ...(playbackId ? {
            playbackId,
            session: { status: { in: [WorkoutStatus.PENDING, WorkoutStatus.IN_PROGRESS] } },
          } : {}),
        },
        data: {
          completed: true,
          completedAt: new Date(),
          watchedDuration: watchedDuration || null,
          actualRPE: actualRPE || null,
        },
      });


      if (!updateResult.count) {
        return NextResponse.json({ error: 'Модуль уже открыт в другом сеансе' }, { status: 409 });
      }

      // Получаем текущую сессию
      const session = await prisma.workoutSession.findUnique({
        where: { id: sessionId },
        include: {
          videos: {
            orderBy: { order: 'asc' },
          },
        },
      });

      if (!session) {
        return NextResponse.json(
          { error: 'Тренировка не найдена' },
          { status: 404 }
        );
      }

      console.log('📊 Session state:', {
        currentVideoIndex: session.currentVideoIndex,
        totalVideos: session.totalVideos,
        videos: session.videos.map((v, i) => ({
          index: i,
          videoId: v.videoId,
          completed: v.completed,
        })),
      });

      // Увеличиваем currentVideoIndex
      const nextIndex = session.currentVideoIndex + 1;
      // Пропущенные модули не блокируют «все просмотрены» (скипы → PARTIAL)
      const allCompleted = session.videos.every((v) => v.completed || v.skipped);


      // Все видео просмотрены — двигаем индекс, но НЕ ставим COMPLETED здесь.
      // Финализацию (статус COMPLETED) И НАЧИСЛЕНИЕ прироста делает единая точка
      // POST /api/training/complete (её зовёт кнопка «Завершить» на workout-
      // странице). Раньше update ставил COMPLETED раньше → complete видел
      // COMPLETED и делал no-op: прирост за цикловые тренировки не начислялся,
      // не показывался поп-ап прироста, не срабатывали дневной лимит и
      // автозакрытие тренерских заданий.
      if (allCompleted || nextIndex >= session.totalVideos) {
        await prisma.workoutSession.update({
          where: { id: sessionId },
          data: { currentVideoIndex: nextIndex },
        });


        return NextResponse.json({
          success: true,
          completed: true,
          message: 'Все модули просмотрены',
        });
      } else {
        // Просто увеличиваем индекс
        await prisma.workoutSession.update({
          where: { id: sessionId },
          data: { currentVideoIndex: nextIndex },
        });


        return NextResponse.json({
          success: true,
          completed: false,
          currentVideoIndex: nextIndex,
          totalVideos: session.totalVideos,
          message: 'Видео завершено',
        });
      }
    }

    // Пропустить модуль (правки «Конец августа»): completed НЕ трогаем —
    // пропущенный модуль не даёт ни XP, ни прироста (античит), но перестаёт
    // блокировать завершение сессии (финиш со скипами = PARTIAL без бонуса,
    // см. /api/training/complete). Клиент ПЕРЕД вызовом показывает
    // предупреждение «что теряешь» (GET /api/training/skip-preview).
    if (action === 'skip' && videoId) {
      const row = await prisma.workoutSessionVideo.findUnique({
        where: { sessionId_videoId: { sessionId, videoId } },
        select: { completed: true, skipped: true },
      });
      if (!row) {
        return NextResponse.json({ error: 'Модуль не найден' }, { status: 404 });
      }
      if (row.completed) {
        return NextResponse.json({ error: 'Модуль уже пройден' }, { status: 400 });
      }
      if (!row.skipped) {
        await prisma.workoutSessionVideo.updateMany({
          where: { sessionId, videoId },
          data: { skipped: true, skippedAt: new Date() },
        });
      }

      const session = await prisma.workoutSession.findUnique({
        where: { id: sessionId },
        include: { videos: { orderBy: { order: 'asc' } } },
      });
      if (!session) {
        return NextResponse.json({ error: 'Тренировка не найдена' }, { status: 404 });
      }

      const anyCompleted = session.videos.some((v) => v.completed);
      const allDone = session.videos.every((v) => v.completed || v.skipped);

      // Пропущены ВСЕ модули — засчитывать нечего: сессия закрывается как
      // SKIPPED (без XP и дня серии). Идемпотентно через статусный notIn.
      if (allDone && !anyCompleted) {
        await prisma.workoutSession.updateMany({
          where: {
            id: sessionId,
            status: { notIn: [WorkoutStatus.COMPLETED, WorkoutStatus.PARTIAL] },
          },
          data: { status: WorkoutStatus.SKIPPED, completedAt: new Date() },
        });
        return NextResponse.json({
          success: true,
          allSkipped: true,
          message: 'Все модули пропущены — тренировка не засчитана',
        });
      }

      return NextResponse.json({
        success: true,
        completed: allDone,
        message: allDone ? 'Остались только пропущенные — можно завершать' : 'Модуль пропущен',
      });
    }

    // Обновить прогресс просмотра (для отслеживания во время просмотра)
    if (action === 'progress' && videoId && watchedDuration !== undefined) {
      const { playbackId, positionSequence } = body;
      const ordered = isWorkoutCheckpoint(body);
      if (!Number.isSafeInteger(watchedDuration) || watchedDuration < 0 || watchedDuration > 2147483647
        || ((playbackId !== undefined || positionSequence !== undefined) && !ordered)) {
        return NextResponse.json({ error: 'Некорректная позиция видео' }, { status: 400 });
      }
      const receivedAt = new Date();
      await prisma.workoutSessionVideo.updateMany({
        where: {
          sessionId, videoId, completed: false, skipped: false,
          session: { status: { in: [WorkoutStatus.PENDING, WorkoutStatus.IN_PROGRESS] } },
          ...(ordered
            ? { playbackId, positionSequence: { lt: positionSequence } }
            : { playbackId: null, OR: [{ watchedDuration: null }, { watchedDuration: { lt: watchedDuration } }] }),
        },
        data: {
          watchedDuration,
          positionSavedAt: (ordered ? checkpointCaptureDate(body, receivedAt) : null) ?? receivedAt,
          ...(ordered ? { positionSequence } : {}),
        },
      });

      return NextResponse.json({
        success: true,
        message: 'Прогресс обновлен',
      });
    }

    return NextResponse.json(
      { error: 'Некорректное действие' },
      { status: 400 }
    );
  } catch (error) {
    console.error('Ошибка обновления тренировки:', error);
    return NextResponse.json(
      { error: 'Ошибка сервера' },
      { status: 500 }
    );
  }
}
