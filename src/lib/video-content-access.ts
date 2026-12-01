import type { NextRequest } from 'next/server';
import { gatePaidContent } from '@/lib/coach/guards';
import { getFreeLessonVideoId } from '@/lib/settings';

export async function gateVideoContent(request: NextRequest, videoId: string) {
  if (videoId === await getFreeLessonVideoId()) return null;
  return gatePaidContent(request);
}
