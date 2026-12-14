import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { updateUserActivity } from '@/lib/updateUserActivity';
import { requireAdminAsync } from '@/lib/admin-session';
import { equipmentNames, isEquipmentList } from '@/lib/video-equipment';
import { isRawUploadUrl } from '@/lib/media/url-plan';
import { hasJobForSource } from '@/lib/media/jobs';
import { kickMediaWorker } from '@/lib/media/worker';
import { getSessionUserId } from '@/lib/auth-server';
import { getFreeLessonVideoId } from '@/lib/settings';

export async function GET(request: NextRequest) {
  try {
    const sessionUserId = await getSessionUserId(request);
    const { searchParams } = new URL(request.url);
    const category = searchParams.get('category');
    const difficulty = searchParams.get('difficulty');
    const trainerId = searchParams.get('trainerId');
    const audience = searchParams.get('audience'); // HOCKEY | ADAPTIVE

    const where: any = {
      isPublished: true, // показываем только опубликованные видео
    };

    // Фильтр по аудитории (для субдомена adaptive.trenki.app)
    if (audience === 'ADAPTIVE') {
      where.audience = { in: ['ADAPTIVE', 'ALL'] };
    } else if (audience === 'HOCKEY') {
      where.audience = { in: ['HOCKEY', 'ALL'] };
    }
    
    if (category && category !== 'all') {
      where.category = category.toUpperCase();
    }
    if (difficulty) {
      where.difficulty = difficulty.toUpperCase();
    }
    if (trainerId) {
      // Тренер видит видео, где он ведущий ИЛИ соавтор (мульти-тренер).
      where.OR = [
        { trainerId },
        { coauthors: { some: { trainerId } } },
      ];
    }

    const videos = await prisma.video.findMany({
      where,
      include: {
        trainer: {
          select: {
            id: true,
            name: true,
            lastName: true,
            avatar: true,
            speciality: true,
          },
        },
        videoTags: {
          include: {
            tag: true
          }
        },
        _count: {
          select: {
            likes: true, // Подсчитываем реальные лайки из VideoLike
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    // Фильтр каталога сравнивает строки точно. Старые варианты одного
    // названия должны совпадать и между разными видео в этом ответе.
    const equipmentLabels = new Map<string, string>();
    const formattedVideos = videos.map(video => {
      // Extract load types from video tags
      const loadTypesFromTags = video.videoTags
        .filter(vt => vt.tag.tagType === 'LOAD' && vt.tag.loadType)
        .map(vt => vt.tag.loadType);

      // Use tag loadTypes first, fallback to video.loadType if no tags
      const loadTypes = loadTypesFromTags.length > 0 
        ? loadTypesFromTags 
        : (video.loadType ? [video.loadType] : []);

      return {
        id: video.id,
        title: video.title,
        description: video.description,
        duration: video.duration, // Возвращаем как число (секунды)
        durationFormatted: formatDuration(video.duration), // Форматированная строка для отображения
        // Сырой videoUrl каталогу НЕ отдаём: плеер получает играбельный URL из
        // гейтированного /api/videos/[id] (paywall + presigned для s3://), а
        // здесь прямые Kinescope-ссылки текли мимо гейта любому залогиненному.
        thumbnail: video.thumbnail,
        category: video.category,
        difficulty: video.difficulty,
        tags: video.tags,
        loadTypes, // Add load types to response
        equipment: equipmentNames(video.equipment, equipmentLabels),
        level: video.level,
        viewsCount: video.viewsCount,
        likesCount: video._count.likes, // Реальное количество лайков из VideoLike
        trainer: {
          id: video.trainer.id,
          name: video.trainer.name,
          lastName: video.trainer.lastName,
          avatar: video.trainer.avatar || '/images/avatars/trainer-avatar-1.png',
          speciality: video.trainer.speciality,
        },
        createdAt: video.createdAt,
        isPublished: video.isPublished,
        rpeMin: video.rpeMin,
        rpeMax: video.rpeMax,
        moduleType: video.moduleType,
        loadType: video.loadType,
        muscleGroup: video.muscleGroup,
      };
    });

    if (sessionUserId) {
      await updateUserActivity(sessionUserId);
    }

    // id «бесплатного занятия недели» — чтобы каталог мог пометить его бейджем.
    const freeLessonVideoId = await getFreeLessonVideoId();
    return NextResponse.json({ videos: formattedVideos, freeLessonVideoId });
  } catch (error) {
    console.error('Error fetching videos:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// Функция для форматирования продолжительности в YouTube формате (MM:SS или H:MM:SS)
function formatDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return '0:00';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  
  if (hours > 0) {
    return `${hours}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${minutes}:${secs.toString().padStart(2, '0')}`;
}

export async function POST(request: NextRequest) {
  const denied = await requireAdminAsync(request);
  if (denied) return denied;
  try {
    const body = await request.json();
    console.log('Received body:', body);
    
    const { 
      title, 
      description, 
      duration, 
      videoUrl, 
      thumbnail, 
      category,
      difficulty,
      trainerId,
      trainerIds, // мульти-тренер: полный список авторов (первый — ведущий)
      tags,
      equipment,
      level,
      isPublished,
      rpeMin,
      rpeMax,
      moduleType: moduleTypeRaw,
      complexity,
      muscleGroup,
      ageGroups, // НОВОЕ для Алгоритма 2.0
      trainingGoals, // НОВОЕ для Алгоритма 2.0
      audience,
      isSfp, // СФП: подходит не только хоккею
      sports, // виды спорта (только если isSfp)
    } = body;

    if (equipment !== undefined && !isEquipmentList(equipment)) {
      return NextResponse.json({ error: 'Неверный список инвентаря' }, { status: 400 });
    }

    // Список авторов: если пришёл непустой trainerIds — берём его, иначе [trainerId].
    // Дедуп с сохранением порядка; первый автор — ведущий (VideoTrainer.order = 0).
    const rawAuthorIds: unknown[] = Array.isArray(trainerIds) && trainerIds.length > 0
      ? trainerIds
      : [trainerId];
    const authorIds = Array.from(
      new Set(rawAuthorIds.filter((t): t is string => typeof t === 'string' && t.length > 0))
    );
    const primaryTrainerId = authorIds[0];

    if (!title || !videoUrl || !category || !difficulty || !primaryTrainerId) {
      return NextResponse.json({
        error: 'title, videoUrl, category, difficulty, and trainerId are required'
      }, { status: 400 });
    }

    // Сырой исходник (s3://uploads/...) заливается приватно и пережимается
    // воркером после сохранения. До конца обработки видео не публикуется —
    // публикацию, о которой просил админ, воркер применит сам.
    const needsProcessing = isRawUploadUrl(videoUrl);
    if (needsProcessing && (await hasJobForSource(videoUrl))) {
      return NextResponse.json(
        { error: 'Этот файл уже использован в другом видео — загрузите файл заново' },
        { status: 400 },
      );
    }

    // Преобразуем duration в число
    const durationNum = parseInt(duration) || 0;
    
    // Преобразуем RPE в числа
    const rpeMinNum = rpeMin ? parseInt(rpeMin.toString()) : null;
    const rpeMaxNum = rpeMax ? parseInt(rpeMax.toString()) : null;

    // Маппинг русских названий модулей в enum ModuleType
    const moduleTypeMap: Record<string, string> = {
      'Разминка': 'WARMUP',
      'ОФП': 'FITNESS',
      'Техника': 'TECHNIQUE',
      'Заминка': 'COOLDOWN',
    };
    
    const moduleTypeEnum = moduleTypeRaw ? moduleTypeMap[moduleTypeRaw] || moduleTypeRaw : null;

    // Маппинг русских названий сложности в enum Complexity
    const complexityMap: Record<string, string> = {
      'Новичок': 'BEGINNER',
      'Любитель': 'AMATEUR',
      'Продвинутый': 'ADVANCED',
      'Профи': 'PRO',
      // «Любой» — видео подходит атлету любого уровня (разминка, заминка):
      // подбор берёт его наравне с видео точного уровня.
      'Любой': 'ANY',
    };
    const complexityEnum = complexity ? complexityMap[complexity] || complexity : null;

    // Маппинг русских названий групп мышц в enum MuscleGroup
    const muscleGroupMap: Record<string, string> = {
      'Все тело': 'FULL_BODY',
      'Низ тела': 'LOWER_BODY',
      'Верх тяга': 'UPPER_PULL',
      'Верх жим': 'UPPER_PUSH',
      'Кор стабилизация': 'CORE_STABILITY',
      'Кор динамика': 'CORE_DYNAMICS',
      'ЛФК плечо': 'PREHAB_SHOULDER',
      'ЛФК колено': 'PREHAB_KNEE',
      'ЛФК спина': 'PREHAB_BACK',
    };
    const muscleGroupEnum = muscleGroup ? muscleGroupMap[muscleGroup] || muscleGroup : null;

    // Обрабатываем loadType - если пустая строка, то null
    const loadTypeValue = body.loadType && body.loadType !== '' ? body.loadType : null;
    
    // Обрабатываем массивы для Алгоритма 2.0
    const ageGroupsArray = Array.isArray(ageGroups) ? ageGroups : [];
    const trainingGoalsArray = Array.isArray(trainingGoals) ? trainingGoals : [];
    // СФП: виды спорта имеют смысл только при поднятой галочке.
    const isSfpFlag = Boolean(isSfp);
    const sportsArray = isSfpFlag && Array.isArray(sports) ? sports : [];

    console.log('isPublished value:', isPublished, 'type:', typeof isPublished);
    console.log('moduleTypeRaw:', moduleTypeRaw, '→ moduleTypeEnum:', moduleTypeEnum);
    console.log('Creating video - loadType:', body.loadType, '→', loadTypeValue);
    console.log('Creating video - ageGroups:', ageGroupsArray);
    console.log('Creating video - trainingGoals:', trainingGoalsArray);

    const video = await prisma.$transaction(async (tx) => {
      const created = await tx.video.create({
        data: {
          title,
          description,
          duration: durationNum,
          videoUrl,
          thumbnail: thumbnail || null,
          category,
          difficulty,
          trainerId: primaryTrainerId, // ведущий автор = первый в списке
          tags: tags || [],
          equipment: equipmentNames(equipment ?? []),
          level: level || null,
          isPublished: needsProcessing ? false : (isPublished ?? false),
          rpeMin: rpeMinNum,
          rpeMax: rpeMaxNum,
          moduleType: moduleTypeEnum as any,
          complexity: complexityEnum as any,
          muscleGroup: muscleGroupEnum as any,
          loadType: loadTypeValue as any,
          ageGroups: ageGroupsArray, // НОВОЕ
          trainingGoals: trainingGoalsArray, // НОВОЕ
          audience: audience || 'HOCKEY',
          isSfp: isSfpFlag,
          sports: sportsArray as any,
        },
        include: {
          trainer: true
        }
      });

      // Задача обработки — в той же транзакции: черновик без задачи (сбой между
      // шагами) навсегда остался бы «сырым» без бейджа и способа починить.
      if (needsProcessing) {
        await tx.mediaJob.create({
          data: {
            targetType: 'VIDEO',
            targetId: created.id,
            sourceUrl: videoUrl,
            publishOnReady: isPublished ?? false,
          },
        });
      }

      // Полный набор авторов (включая ведущего), order = позиция в списке.
      await tx.videoTrainer.createMany({
        data: authorIds.map((tid, index) => ({
          videoId: created.id,
          trainerId: tid,
          order: index,
        })),
        skipDuplicates: true,
      });

      return created;
    });

    console.log('Created video with isPublished:', video.isPublished);

    // Автоматически создаём LoadType тег, если указан loadType
    if (body.loadType) {
      console.log('Creating LoadType tag for:', body.loadType);
      
      // Маппинг типов нагрузки на LoadType enum (из prisma/schema.prisma)
      // Теперь loadType приходит уже в формате enum (MAX_STRENGTH, POWER, etc)
      const loadTypeEnum = body.loadType;
      
      if (loadTypeEnum) {
        // Находим LoadType тег по имени
        const tagName = `LoadType:${loadTypeEnum}`;
        let loadTypeTag = await prisma.tag.findUnique({
          where: { name: tagName }
        });

        // Если не найден, создаём
        if (!loadTypeTag) {
          loadTypeTag = await prisma.tag.create({
            data: {
              name: tagName,
              displayName: loadTypeEnum,
              tagType: 'LOAD',
              loadType: loadTypeEnum as any,
              order: 0,
            }
          });
        }

        // Создаём связь VideoTag
        await prisma.videoTag.upsert({
          where: {
            videoId_tagId: {
              videoId: video.id,
              tagId: loadTypeTag.id,
            }
          },
          create: {
            videoId: video.id,
            tagId: loadTypeTag.id,
          },
          update: {},
        });

        console.log(`✅ LoadType tag created: ${tagName} for video ${video.id}`);
      } else {
        console.warn(`⚠️ No LoadType mapping for: ${body.loadType}`);
      }
    }

    if (needsProcessing) kickMediaWorker({ immediate: true });

    return NextResponse.json({ video, id: video.id, processing: needsProcessing });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      // Уникальный sourceUrl: двойной сабмит — карточка уже создана первым запросом.
      return NextResponse.json(
        { error: 'Видео с этим файлом уже сохранено — обновите список' },
        { status: 409 },
      );
    }
    console.error('Error creating video:', error);
    console.error('Error details:', error.message);
    return NextResponse.json({ 
      error: 'Internal server error', 
    }, { status: 500 });
  }
}
