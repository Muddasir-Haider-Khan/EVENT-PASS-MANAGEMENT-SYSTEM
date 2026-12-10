import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { publicSubmissionSchema } from '@/lib/validation';
import { rateLimitAsync, RATE_LIMITS, getRateLimitHeaders, getClientIp } from '@/lib/rate-limit';

export async function POST(
  req: NextRequest,
  { params }: { params: { slug: string } }
) {
  const ip = getClientIp(req);
  const rl = await rateLimitAsync(`submit:${ip}`, RATE_LIMITS.formSubmission);
  if (!rl.success) {
    return NextResponse.json(
      { error: 'Too many submissions. Please try again later.' },
      { status: 429, headers: getRateLimitHeaders(rl) }
    );
  }

  try {
    const event = await prisma.event.findUnique({
      where: { slug: params.slug },
      include: {
        formFields: true,
        participantTypes: {
          include: { formFields: true },
        },
        eventManager: { select: { accountNumber: true, paymentPhone: true } },
      },
    });

    if (!event || event.status !== 'ACTIVE') {
      return NextResponse.json({ error: 'Event not found' }, { status: 404 });
    }

    const body = await req.json();
    const parsed = publicSubmissionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0].message }, { status: 400 });
    }

    const { responses, email, photoUrl, phone, participantTypeId, paymentScreenshotUrl } = parsed.data;
    const normalizedEmail = email.trim().toLowerCase();

    // WhatsApp number and full name are mandatory on every form; the face photo
    // unless the event manager switched it off for the selected category
    const selectedType = event.participantTypes?.find((t) => t.id === participantTypeId);
    const photoRequired = selectedType ? selectedType.requirePhoto : true;
    if (photoRequired && !photoUrl) {
      return NextResponse.json({ error: 'Participant face photo is required' }, { status: 400 });
    }
    if (!phone || !phone.trim()) {
      return NextResponse.json({ error: 'WhatsApp number is required' }, { status: 400 });
    }
    const fullName = (responses as Record<string, unknown>)?.fullName;
    if (typeof fullName !== 'string' || !fullName.trim()) {
      return NextResponse.json({ error: 'Full name is required' }, { status: 400 });
    }

    // Payment proof is mandatory whenever the event collects a fee
    const paymentRequired = !!(event.eventManager?.accountNumber || event.eventManager?.paymentPhone);
    if (paymentRequired && !paymentScreenshotUrl) {
      return NextResponse.json({ error: 'Payment screenshot is required' }, { status: 400 });
    }

    // Extract groupMembers if present in responses
    const groupMembers = Array.isArray((responses as Record<string, unknown>)?.groupMembers)
      ? ((responses as Record<string, unknown>).groupMembers as Array<{ email?: string; name?: string }>)
      : [];

    const emailsToCheck = new Set<string>();
    emailsToCheck.add(normalizedEmail);

    for (const member of groupMembers) {
      if (member.email && typeof member.email === 'string') {
        const mEmail = member.email.trim().toLowerCase();
        if (emailsToCheck.has(mEmail) && mEmail !== normalizedEmail) {
          return NextResponse.json(
            { error: `Duplicate email (${mEmail}) found within the delegation list.` },
            { status: 400 }
          );
        }
        emailsToCheck.add(mEmail);
      }
    }

    const emailList = Array.from(emailsToCheck);

    // Check if an application with any of these emails already exists for this event
    const existingSub = await prisma.submission.findFirst({
      where: {
        eventId: event.id,
        email: { in: emailList, mode: 'insensitive' },
      },
    });

    if (existingSub) {
      return NextResponse.json(
        { error: `An application with email (${existingSub.email}) has already been submitted for this event.` },
        { status: 400 }
      );
    }

    // Check if a pass has already been issued for any of these emails
    const existingPart = await prisma.participant.findFirst({
      where: {
        eventId: event.id,
        email: { in: emailList, mode: 'insensitive' },
      },
    });

    if (existingPart) {
      return NextResponse.json(
        { error: `A pass has already been issued for email (${existingPart.email}) for this event.` },
        { status: 400 }
      );
    }

    // Determine target form fields (category-specific or event general)
    const selectedCategory = event.participantTypes?.find((t) => t.id === participantTypeId);
    const targetFields = selectedCategory
      ? (selectedCategory.formFields || [])
      : (event.formFields || []);

    // Enrich responses object with top-level fields (email, phone, etc.) for any corresponding form fields
    const finalResponses: Record<string, unknown> = { ...responses };
    for (const field of targetFields) {
      const labelLower = (field.label || '').toLowerCase().trim();
      if (field.type === 'EMAIL' || labelLower === 'email' || labelLower === 'email address') {
        finalResponses[field.id] = normalizedEmail;
      }
      if ((field.type === 'SHORT_TEXT' || field.type === 'NUMBER') && (labelLower.includes('phone') || labelLower.includes('whatsapp')) && phone) {
        finalResponses[field.id] = phone;
      }
    }

    // Validate required fields against finalResponses
    for (const field of targetFields) {
      const val = finalResponses[field.id];
      if (field.required && (val === undefined || val === null || val === '')) {
        return NextResponse.json(
          { error: `${field.label} is required` },
          { status: 400 }
        );
      }
    }

    const submission = await prisma.submission.create({
      data: {
        eventId: event.id,
        responses: finalResponses as object,
        email: normalizedEmail,
        photoUrl: photoRequired ? photoUrl || null : null,
        paymentScreenshotUrl: paymentScreenshotUrl || null,
        phone: phone || null,
        participantTypeId: participantTypeId || null,
        status: 'PENDING',
      },
    });

    return NextResponse.json(
      {
        success: true,
        submissionId: submission.id,
        payment: {
          accountNumber: event.eventManager?.accountNumber || null,
          paymentPhone: event.eventManager?.paymentPhone || null,
        },
      },
      { status: 201 }
    );
  } catch (error) {
    console.error('Submission error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
