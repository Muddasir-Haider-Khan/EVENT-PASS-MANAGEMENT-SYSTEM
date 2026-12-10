import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest } from '@/lib/auth';
import { uploadFile, validateImageFile } from '@/lib/imagekit';
import { rateLimitAsync, getClientIp } from '@/lib/rate-limit';
import { prisma } from '@/lib/db';

export async function POST(req: NextRequest) {
  try {
    // 1. Session verification: Super Admin / Event Manager, or a public registrant
    //    uploading to a published, active event (face photo, payment screenshot).
    const saSession = getSessionFromRequest(req, 'super_admin');
    const emSession = getSessionFromRequest(req, 'event_manager');

    const formData = await req.formData();
    const publicSlug = !saSession && !emSession ? (formData.get('publicSlug') as string | null) : null;

    let publicEventId: string | null = null;
    if (publicSlug) {
      const event = await prisma.event.findUnique({
        where: { slug: publicSlug },
        select: { id: true, status: true },
      });
      if (!event || event.status !== 'ACTIVE') {
        return NextResponse.json({ error: 'Event not found' }, { status: 404 });
      }
      publicEventId = event.id;
    }

    if (!saSession && !emSession && !publicEventId) {
      return NextResponse.json({ error: 'Unauthorized — active session required' }, { status: 401 });
    }

    // 2. Rate limiting by IP
    const ip = getClientIp(req);
    const limitResult = await rateLimitAsync(`ik_upload:${ip}`, { maxRequests: 10, windowMs: 60_000 });
    if (!limitResult.success) {
      return NextResponse.json(
        { error: 'Too many upload requests. Please try again in a minute.' },
        { status: 429 }
      );
    }

    const file = formData.get('file') as File | null;

    if (!file) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 });
    }

    // 3. Server-side folder derivation
    let folder = '/epms/uploads';
    if (publicEventId) {
      const kind = formData.get('kind') === 'payment' ? 'payments' : 'photos';
      folder = `/epms/events/${publicEventId}/submissions/${kind}`;
    } else if (saSession) {
      const requestedFolder = formData.get('folder') as string | null;
      if (requestedFolder && !requestedFolder.includes('..') && requestedFolder.startsWith('/epms/')) {
        folder = requestedFolder;
      } else {
        folder = '/epms/events/logos';
      }
    } else if (emSession && emSession.eventId) {
      folder = `/epms/events/${emSession.eventId}/branding`;
    }

    // 4. File validation (type & max 6MB, SVG rejected)
    const validation = validateImageFile(file.type, file.size);
    if (!validation.valid) {
      return NextResponse.json({ error: validation.error }, { status: 400 });
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // Sanitize file name
    const sanitizedFileName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');

    const result = await uploadFile(buffer, sanitizedFileName, folder);

    return NextResponse.json({
      url: result.url,
      fileId: result.fileId,
      name: result.name,
      thumbnailUrl: result.thumbnailUrl,
    });
  } catch (error: unknown) {
    console.error('ImageKit Upload Error:', error);
    const message = error instanceof Error ? error.message : 'Failed to upload image to ImageKit';
    return NextResponse.json(
      { error: message },
      { status: 500 }
    );
  }
}
