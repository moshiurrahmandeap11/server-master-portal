import { Request, Response } from 'express';
import status from 'http-status';
import { catchAsync } from '../../shared/catchAsync';
import { prisma } from '../../lib/prisma';
import AppError from '../../errorHelpers/AppError';
import { UserRole } from '../../../generated/prisma';

export const contactController = {
  submitMessage: catchAsync(async (req: Request, res: Response) => {
    const { name, phone, email, subject, message, category } = req.body;

    if (!name || !phone || !message) {
      throw new AppError(status.BAD_REQUEST, 'নাম, মোবাইল নম্বর এবং বার্তার বিবরণ আবশ্যক।');
    }

    const normalizedPhone = String(phone)
      .trim()
      .replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)))
      .replace(/[\s\-+]/g, '')
      .replace(/^88/, '');
    if (!/^01[3-9]\d{8}$/.test(normalizedPhone)) {
      throw new AppError(status.BAD_REQUEST, 'সঠিক ১১ সংখ্যার বাংলাদেশী মোবাইল নম্বর দিন (যেমন: 017XXXXXXXX)।');
    }

    const cleanEmail = email ? email.trim().toLowerCase() : 'support@moshiur.pro';
    const cooldownSince = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recentTicket = await prisma.contactMessage.findFirst({
      where: {
        createdAt: { gte: cooldownSince },
        OR: [
          { phone: normalizedPhone },
          ...(cleanEmail && cleanEmail !== 'support@moshiur.pro' ? [{ email: cleanEmail }] : []),
        ],
      },
      select: { id: true, ticketId: true, createdAt: true },
    });
    if (recentTicket) {
      throw new AppError(
        status.TOO_MANY_REQUESTS,
        `আপনি ইতিমধ্যে গত ২৪ ঘণ্টার মধ্যে একটি বার্তা/টিকেট (${recentTicket.ticketId || recentTicket.id}) পাঠিয়েছেন। অনুগ্রহ করে ২৪ ঘণ্টা পর পুনরায় চেষ্টা করুন।`,
      );
    }

    const ticketId = `TCK-2026-${Math.floor(1000 + Math.random() * 9000)}`;
    const fullSubject = subject || (category ? `[${category}] সাধারণ অনুসন্ধান` : 'সাধারণ অনুসন্ধান');

    const contact = await prisma.contactMessage.create({
      data: {
        id: ticketId,
        ticketId,
        name: name.trim(),
        phone: normalizedPhone,
        email: cleanEmail,
        subject: fullSubject,
        category: category || 'general',
        message: message.trim(),
        status: 'unread',
      },
    });

    return res.status(201).json({
      success: true,
      ticketId: contact.id,
      message: 'আপনার বার্তাটি সফলভাবে পাঠানো হয়েছে! আমাদের কাস্টমার সাপোর্ট দ্রুত যোগাযোগ করবে।',
      data: contact,
    });
  }),

  getMessagesOrTrack: catchAsync(async (req: Request, res: Response) => {
    const ticketId = (req.query.ticketId || req.query.id) as string | undefined;
    const phone = req.query.phone as string | undefined;
    const isStaff = req.user?.role === UserRole.ADMIN || req.user?.role === UserRole.OPERATOR;

    if (ticketId) {
      const ticket = await prisma.contactMessage.findFirst({
        where: { OR: [{ id: ticketId.trim() }, { ticketId: ticketId.trim() }] },
      });

      if (!ticket) {
        return res.status(404).json({
          success: false,
          error: 'এই টিকেট নম্বরের কোনো বার্তা বা অভিযোগ পাওয়া যায়নি।',
        });
      }

      const publicTicket = isStaff
        ? ticket
        : {
            id: ticket.id,
            ticketId: ticket.ticketId || ticket.id,
            subject: ticket.subject,
            category: ticket.category,
            status: ticket.status,
            replyNotes: ticket.replyNotes,
            createdAt: ticket.createdAt,
            updatedAt: ticket.updatedAt,
          };

      return res.status(200).json({
        success: true,
        ticket: publicTicket,
        data: publicTicket,
      });
    }

    if (phone) {
      const normalizedPhone = String(phone)
        .trim()
        .replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)))
        .replace(/[\s\-+]/g, '')
        .replace(/^88/, '');

      if (!isStaff && !/^01[3-9]\d{8}$/.test(normalizedPhone)) {
        return res.status(400).json({
          success: false,
          error: 'অনুগ্রহ করে সঠিক ১১ সংখ্যার মোবাইল নম্বর (01XXXXXXXXX) অথবা টিকেট আইডি (TCK-...) দিন।',
        });
      }

      const rawMessages = await prisma.contactMessage.findMany({
        where: {
          OR: [{ phone: phone.trim() }, { phone: normalizedPhone }],
        },
        orderBy: { createdAt: 'desc' },
        take: 20,
      });

      const messages = isStaff
        ? rawMessages
        : rawMessages.map((t) => ({
            id: t.id,
            ticketId: t.ticketId || t.id,
            subject: t.subject,
            category: t.category,
            status: t.status,
            replyNotes: t.replyNotes,
            createdAt: t.createdAt,
            updatedAt: t.updatedAt,
          }));

      return res.status(200).json({
        success: true,
        messages,
        data: messages,
      });
    }

    if (!isStaff) {
      throw new AppError(status.UNAUTHORIZED, 'সকল বার্তা দেখতে অনুগ্রহ করে অ্যাডমিন হিসেবে লগইন করুন অথবা টিকেট নম্বর দিয়ে ট্র্যাক করুন।');
    }

    // Staff-only list
    const messages = await prisma.contactMessage.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    return res.status(200).json({
      success: true,
      messages,
      data: messages,
    });
  }),
};
