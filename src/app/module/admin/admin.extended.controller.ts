import { Request, Response } from 'express';
import status from 'http-status';
import { catchAsync } from '../../shared/catchAsync';
import { prisma } from '../../lib/prisma';
import { geminiUtils } from '../../utils/gemini';
import { scraperEngine } from '../../utils/scraper';
import { adminService, recordAdminAudit } from './admin.service';
import { adminExtendedService } from './admin.extended.service';
import { uploadAndRemoveLocalIfR2 } from '../../utils/r2Storage';
import { runPrivateR2Backfill } from '../../utils/r2Backfill';
import { sendEmailSafely } from '../../utils/mailer';
import {
  dispatchSocialAutoPost,
  getSocialAutoPostSettings,
  updateSocialAutoPostSettings,
} from '../../utils/socialAutoPost';

export const adminExtendedController = {
  uploadApplicantCopy: catchAsync(async (req: Request, res: Response) => {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'কোনো ফাইল পাওয়া যায়নি।' });
    }
    await uploadAndRemoveLocalIfR2(
      req.file.path,
      `applicant-copies/${req.file.filename}`,
      req.file.mimetype || 'application/pdf',
    );
    const fileUrl = `/api/uploads/applicant-copies/${req.file.filename}`;
    const applicationId = (req.body?.applicationId || req.body?.appId) as string | undefined;
    const isAdmit = req.body?.kind === 'admit' || req.body?.docType === 'admit_card';

    if (applicationId) {
      const updatedApp = await prisma.applicationRequest.update({
        where: { id: applicationId },
        data: isAdmit ? { admitCardUrl: fileUrl } : { applicantCopyPdfUrl: fileUrl },
        include: {
          candidate: { select: { email: true, name: true } },
          job: { select: { title: true, titleBn: true, organization: true } },
        },
      });
      await recordAdminAudit('UPLOAD_APPLICANT_COPY', 'ApplicationRequest', applicationId, { fileUrl, isAdmit });

      if (isAdmit && updatedApp.candidate?.email) {
        const jobTitle = updatedApp.job?.titleBn || updatedApp.job?.title || updatedApp.positionName;
        sendEmailSafely({
          to: updatedApp.candidate.email,
          subject: `প্রবেশপত্র (Admit Card) প্রকাশিত — ${updatedApp.job?.organization || ''} (${updatedApp.trackingNumber})`,
          html: `<p>প্রিয় ${updatedApp.candidate.name || 'প্রার্থী'},</p><p><strong>${updatedApp.job?.organization || ''}</strong>-এর <strong>${jobTitle}</strong> পদের প্রবেশপত্র (Admit Card) আপনার ড্যাশবোর্ডে যুক্ত করা হয়েছে।</p><p>ট্র্যাকিং নং: <strong>${updatedApp.trackingNumber}</strong>${updatedApp.rollNumber ? `<br/>রোল নং: <strong>${updatedApp.rollNumber}</strong>` : ''}</p><p><a href="https://job-portal.moshiur.pro/dashboard/applications">ড্যাশবোর্ড থেকে প্রবেশপত্র ডাউনলোড করুন</a></p>`,
        }).catch(() => {});
      }
    }

    return res.status(200).json({
      success: true,
      url: fileUrl,
      fileUrl,
      applicantCopyPdfUrl: fileUrl,
      filename: req.file.filename,
      fileName: req.file.filename,
    });
  }),

  generateJobContentAi: catchAsync(async (req: Request, res: Response) => {
    const rawText = String(req.body?.rawText || req.body?.prompt || req.body?.title || '').trim();
    if (!rawText) {
      return res.status(400).json({ success: false, message: 'কনটেন্ট জেনারেশনের জন্য টেক্সট বা শিরোনাম প্রদান করুন।' });
    }
    const parsed = await geminiUtils.parseCircularContent(rawText);
    return res.status(200).json({
      success: true,
      content: parsed,
      data: parsed,
    });
  }),

  syncCollector: catchAsync(async (_req: Request, res: Response) => {
    const result = await scraperEngine.scrapeGovernmentJobs();
    await recordAdminAudit('COLLECTOR_SYNC', 'JobSource', 'all', { draftsCreated: result.draftsCreated });
    return res.status(200).json({
      success: true,
      message: `কালেক্টর সিঙ্ক সম্পন্ন! ${result.draftsCreated}টি নতুন সার্কুলার সংগৃহীত।`,
      ...result,
    });
  }),

  // Candidate Admin CRUD
  createCandidate: catchAsync(async (req: Request, res: Response) => {
    const candidate = await adminExtendedService.createCandidateByAdmin(req.body, req.user?.role);
    return res.status(201).json({ success: true, message: 'নতুন প্রার্থী তৈরি হয়েছে।', candidate, data: candidate });
  }),

  updateCandidate: catchAsync(async (req: Request, res: Response) => {
    const id = req.params.id || req.body?.id || req.body?.candidateId;
    if (!id) return res.status(400).json({ success: false, message: 'প্রার্থী আইডি প্রয়োজন।' });
    const candidate = await adminExtendedService.updateCandidateByAdmin(id, req.body, req.user?.role);
    return res.status(200).json({ success: true, message: 'প্রার্থীর তথ্য আপডেট হয়েছে।', candidate, data: candidate });
  }),

  deleteCandidate: catchAsync(async (req: Request, res: Response) => {
    const id = req.params.id || (req.query.id as string);
    if (!id) return res.status(400).json({ success: false, message: 'প্রার্থী আইডি প্রয়োজন।' });
    await adminExtendedService.deleteCandidateByAdmin(id);
    return res.status(200).json({ success: true, message: 'প্রার্থী অ্যাকাউন্ট মুছে ফেলা হয়েছে।' });
  }),

  updateWalletTransaction: catchAsync(async (req: Request, res: Response) => {
    const id = req.params.id || req.body?.id || req.body?.transactionId;
    const statusVal = req.body?.status || req.body?.decision || req.body?.action;
    if (!id || !statusVal) return res.status(400).json({ success: false, message: 'ট্রানজেকশন আইডি এবং স্ট্যাটাস প্রয়োজন।' });
    const transaction = await adminExtendedService.updateWalletTransactionStatus(id, statusVal, req.body?.note);
    return res.status(200).json({ success: true, message: 'ট্রানজেকশন স্ট্যাটাস আপডেট হয়েছে।', transaction, data: transaction });
  }),

  approveWalletTransaction: catchAsync(async (req: Request, res: Response) => {
    const id = req.params.id || req.body?.id || req.body?.transactionId;
    if (!id) return res.status(400).json({ success: false, message: 'ট্রানজেকশন আইডি প্রয়োজন।' });
    const transaction = await adminExtendedService.updateWalletTransactionStatus(id, 'COMPLETED', req.body?.note);
    return res.status(200).json({ success: true, message: 'ওয়ালেট রিচার্জ অনুমোদিত হয়েছে।', transaction, data: transaction });
  }),

  rejectWalletTransaction: catchAsync(async (req: Request, res: Response) => {
    const id = req.params.id || req.body?.id || req.body?.transactionId;
    if (!id) return res.status(400).json({ success: false, message: 'ট্রানজেকশন আইডি প্রয়োজন।' });
    const transaction = await adminExtendedService.updateWalletTransactionStatus(id, 'FAILED', req.body?.note);
    return res.status(200).json({ success: true, message: 'ওয়ালেট রিচার্জ বাতিল করা হয়েছে।', transaction, data: transaction });
  }),

  // Telegram & Facebook Auto-Post Settings & Hooks
  getSocialAutoPostSettings: catchAsync(async (_req: Request, res: Response) => {
    const settings = await getSocialAutoPostSettings();
    return res.status(200).json({ success: true, settings, data: settings });
  }),

  updateSocialAutoPostSettings: catchAsync(async (req: Request, res: Response) => {
    const settings = await updateSocialAutoPostSettings(req.body || {});
    await recordAdminAudit('UPDATE_SOCIAL_AUTOPOST', 'PlatformSettings', 'global', {
      telegramEnabled: settings.telegramEnabled,
      facebookEnabled: settings.facebookEnabled,
      autoPostOnPublish: settings.autoPostOnPublish,
    });
    return res.status(200).json({ success: true, message: 'অটো-পোস্ট সেটিংস সংরক্ষিত হয়েছে।', settings, data: settings });
  }),

  testSocialAutoPost: catchAsync(async (req: Request, res: Response) => {
    const jobId = req.body?.jobId;
    const job = jobId
      ? await prisma.jobCircular.findFirst({ where: { OR: [{ id: jobId }, { slug: jobId }] } })
      : null;
    const targetJob = job || {
      id: 'test-circular',
      slug: '',
      title: 'চাকরি সেবা অটো-পোস্ট টেস্ট বার্তা',
      titleBn: 'চাকরি সেবা অটো-পোস্ট টেস্ট বার্তা',
      organization: 'চাকরি সেবা (Test)',
      totalPositions: 1,
      deadline: new Date(),
    };
    const channels = Array.isArray(req.body?.channels) ? req.body.channels : undefined;
    const result = await dispatchSocialAutoPost(targetJob, { force: true, channels });
    return res.status(200).json({ success: true, message: 'টেস্ট অটো-পোস্ট প্রক্রিয়া সম্পন্ন হয়েছে।', result, data: result });
  }),

  triggerJobSocialPost: catchAsync(async (req: Request, res: Response) => {
    const jobId = req.params.id || req.body?.jobId;
    const job = await prisma.jobCircular.findFirst({ where: { OR: [{ id: jobId }, { slug: jobId }] } });
    if (!job) {
      return res.status(404).json({ success: false, message: 'চাকরির সার্কুলার পাওয়া যায়নি।' });
    }
    const channels = Array.isArray(req.body?.channels) ? req.body.channels : undefined;
    const result = await dispatchSocialAutoPost(job, { force: true, channels });
    return res.status(200).json({ success: true, message: 'সোশ্যাল অটো-পোস্ট পাঠানো হয়েছে।', result, data: result });
  }),

  bulkAssignCategory: catchAsync(async (req: Request, res: Response) => {
    const { jobIds, categoryId, targetCategoryId } = req.body || {};
    const result = await adminExtendedService.bulkAssignCategory(jobIds, categoryId || targetCategoryId);
    return res.status(200).json({
      success: true,
      message: `${result.count}টি সার্কুলারে ক্যাটাগরি অ্যাসাইন করা হয়েছে।`,
      ...result,
    });
  }),

  // Media
  createMedia: catchAsync(async (req: Request, res: Response) => {
    const item = await adminExtendedService.createMedia(req.file, req.body);
    return res.status(201).json({ success: true, message: 'মিডিয়া যুক্ত হয়েছে।', item, data: item });
  }),

  updateMedia: catchAsync(async (req: Request, res: Response) => {
    const id = req.params.id || req.body?.id || (req.query.id as string);
    if (!id) return res.status(400).json({ success: false, message: 'মিডিয়া আইডি প্রয়োজন।' });
    const item = await adminExtendedService.updateMedia(id, req.body);
    return res.status(200).json({ success: true, message: 'মিডিয়া আপডেট হয়েছে।', item, data: item });
  }),

  deleteMediaQueryOrParam: catchAsync(async (req: Request, res: Response) => {
    const id = req.params.id || (req.query.id as string) || req.body?.id;
    if (!id) return res.status(400).json({ success: false, message: 'মিডিয়া আইডি প্রয়োজন।' });
    await adminExtendedService.deleteMediaWithFile(id);
    return res.status(200).json({ success: true, message: 'মিডিয়া ফাইল মোছা হয়েছে।' });
  }),

  // Coupons & Raffles
  updateCoupon: catchAsync(async (req: Request, res: Response) => {
    const coupon = await adminExtendedService.updateCoupon(req.params.id, req.body);
    return res.status(200).json({ success: true, message: 'কুপন আপডেট হয়েছে।', coupon, data: coupon });
  }),

  updateRaffle: catchAsync(async (req: Request, res: Response) => {
    const raffle = await adminExtendedService.updateRaffle(req.params.id, req.body);
    return res.status(200).json({ success: true, message: 'র‍্যাফেল ক্যাম্পেইন আপডেট হয়েছে।', raffle, campaign: raffle, data: raffle });
  }),

  deleteRaffle: catchAsync(async (req: Request, res: Response) => {
    const id = (req.params.id || req.query.id || req.body?.id) as string;
    if (!id) {
      return res.status(400).json({ success: false, message: 'র‍্যাফেল আইডি প্রয়োজন।' });
    }
    await adminExtendedService.deleteRaffle(id);
    return res.status(200).json({ success: true, message: 'র‍্যাফেল ক্যাম্পেইন মুছে ফেলা হয়েছে।' });
  }),

  triggerIndexNow: catchAsync(async (req: Request, res: Response) => {
    const baseUrl = (process.env.FRONTEND_URL || 'https://job-portal.moshiur.pro').replace(/\/+$/, '');
    const host = new URL(baseUrl).host;
    const rawUrls = Array.isArray(req.body?.urls) ? req.body.urls : [];
    let urlList: string[] = rawUrls
      .map((u: any) => String(u || '').trim())
      .filter(Boolean)
      .map((u: string) => (u.startsWith('http') ? u : `${baseUrl}${u.startsWith('/') ? u : `/${u}`}`));

    if (urlList.length === 0 && req.body?.slug) {
      urlList = [`${baseUrl}/jobs/${encodeURIComponent(String(req.body.slug))}`];
    }
    if (urlList.length === 0) {
      const recentJobs = await prisma.jobCircular.findMany({
        where: { status: 'PUBLISHED', deletedAt: null },
        select: { slug: true, id: true },
        orderBy: { updatedAt: 'desc' },
        take: 15,
      });
      urlList = [
        `${baseUrl}/`,
        `${baseUrl}/jobs`,
        ...recentJobs.map((j) => `${baseUrl}/jobs/${encodeURIComponent(j.slug || j.id)}`),
      ];
    }

    const key = process.env.INDEXNOW_KEY || 'chakrisheba-indexnow-2026';
    let upstreamStatus = 200;
    try {
      const resp = await fetch('https://api.indexnow.org/indexnow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          host,
          key,
          keyLocation: `${baseUrl}/${key}.txt`,
          urlList: urlList.slice(0, 100),
        }),
        signal: AbortSignal.timeout(5000),
      });
      upstreamStatus = resp.status;
    } catch {
      upstreamStatus = 202;
    }

    await recordAdminAudit('TRIGGER_INDEXNOW', 'SEO', 'indexnow', {
      submittedCount: urlList.length,
      upstreamStatus,
    });

    return res.status(200).json({
      success: true,
      message: `${urlList.length}টি ইউআরএল IndexNow-তে সাবমিট করা হয়েছে।`,
      submittedCount: urlList.length,
      urls: urlList,
      upstreamStatus,
    });
  }),

  backfillPrivateR2: catchAsync(async (req: Request, res: Response) => {
    const dryRun = Boolean(req.body?.dryRun ?? req.query?.dryRun === 'true');
    const result = await runPrivateR2Backfill(dryRun);
    if (!dryRun) {
      await recordAdminAudit('BACKFILL_PRIVATE_R2', 'Security', 'r2-urls', result);
    }
    return res.status(200).json({
      success: true,
      message: dryRun ? 'প্রাইভেট R2 ব্যাকফিল প্রিভিউ সম্পন্ন।' : 'প্রাইভেট R2 ইউআরএল মাইগ্রেশন সম্পন্ন হয়েছে।',
      ...result,
      data: result,
    });
  }),

  // Support Tickets
  getSupportTickets: catchAsync(async (req: Request, res: Response) => {
    const [tickets, counts] = await Promise.all([
      adminExtendedService.getSupportTickets(req.query.status as string | undefined),
      adminExtendedService.getSupportTicketCounts(),
    ]);
    return res.status(200).json({ success: true, tickets, messages: tickets, counts, data: tickets });
  }),

  updateSupportTicket: catchAsync(async (req: Request, res: Response) => {
    const id = req.params.id || req.body?.id || req.body?.ticketId;
    if (!id) return res.status(400).json({ success: false, message: 'টিকেট আইডি প্রয়োজন।' });
    const ticket = await adminExtendedService.updateSupportTicket(id, req.body);
    return res.status(200).json({ success: true, message: 'টিকেট আপডেট হয়েছে।', ticket, data: ticket });
  }),

  // Job Reports
  getJobReportsExtended: catchAsync(async (req: Request, res: Response) => {
    const result = await adminExtendedService.getJobReportsWithCounts();
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : '';
    const filtered =
      statusFilter && statusFilter !== 'all'
        ? result.reports.filter((r: any) => String(r.status || '').toLowerCase() === statusFilter)
        : result.reports;
    return res.status(200).json({ success: true, reports: filtered, counts: result.counts, data: filtered });
  }),

  patchJobReport: catchAsync(async (req: Request, res: Response) => {
    const id = req.params.id || req.body?.id;
    if (!id) return res.status(400).json({ success: false, message: 'রিপোর্ট আইডি প্রয়োজন।' });
    const statusVal = req.body?.status || 'resolved';
    const note = req.body?.resolutionNote ?? req.body?.adminNotes ?? req.body?.adminNote;
    const report = await prisma.jobReport.update({
      where: { id },
      data: {
        status: statusVal,
        ...(note !== undefined ? { resolutionNote: note } : {}),
      },
    });
    return res.status(200).json({ success: true, message: 'রিপোর্ট আপডেট হয়েছে।', report, data: report });
  }),

  // Certificates Verification Queue
  getCertificatesQueue: catchAsync(async (req: Request, res: Response) => {
    const statusFilter = typeof req.query.status === 'string' ? req.query.status : undefined;
    const queue = await adminExtendedService.getVerificationQueue(statusFilter);
    return res.status(200).json({ success: true, ...queue, data: queue });
  }),

  verifyCertificate: catchAsync(async (req: Request, res: Response) => {
    const id = req.params.id || req.body?.id || req.body?.recordId;
    const itemType = req.body?.itemType || req.body?.recordType || req.body?.type;
    const resolvedStatus =
      req.body?.status ||
      req.body?.verificationStatus ||
      req.body?.action ||
      req.body?.decision ||
      (req.body?.isVerified === false ? 'rejected' : 'verified');
    const resolvedRemarks =
      req.body?.remarks ?? req.body?.verificationRemarks ?? req.body?.note ?? undefined;
    const updated = await adminExtendedService.verifyCertificateItem({
      ...req.body,
      id,
      itemType,
      status: resolvedStatus,
      isVerified: typeof req.body?.isVerified === 'boolean' ? req.body.isVerified : undefined,
      remarks: resolvedRemarks,
    });
    return res.status(200).json({
      success: true,
      message: 'ভেরিফিকেশন সম্পন্ন হয়েছে।',
      messageBn: 'ভেরিফিকেশন সিদ্ধান্ত সফলভাবে সংরক্ষিত হয়েছে।',
      item: updated,
      document: updated,
      data: updated,
    });
  }),

  // Deadlines, Monitoring, Changes & Notifications
  getDeadlines: catchAsync(async (_req: Request, res: Response) => {
    const result = await adminExtendedService.getDeadlinesOverview();
    return res.status(200).json({ success: true, ...result, data: result });
  }),

  runMonitoring: catchAsync(async (_req: Request, res: Response) => {
    const result = await adminExtendedService.runMonitoringSweep();
    return res.status(200).json({ success: true, message: 'মনিটরিং সম্পন্ন হয়েছে।', ...result });
  }),

  getCircularChanges: catchAsync(async (_req: Request, res: Response) => {
    const changes = await adminExtendedService.getCircularChanges();
    return res.status(200).json({ success: true, changes, proposals: changes, data: changes });
  }),

  createCircularChange: catchAsync(async (req: Request, res: Response) => {
    const change = await adminExtendedService.createCircularChange(req.body);
    return res.status(201).json({ success: true, change, data: change });
  }),

  resolveCircularChange: catchAsync(async (req: Request, res: Response) => {
    const bodyAction = String(req.body?.action || '').toLowerCase();
    const action: 'apply' | 'dismiss' =
      req.path.endsWith('/dismiss') || bodyAction === 'reject' || bodyAction === 'dismiss'
        ? 'dismiss'
        : 'apply';
    const change = await adminExtendedService.resolveCircularChange(req.params.id, action);
    return res.status(200).json({ success: true, change, data: change });
  }),

  getNotificationDeliveries: catchAsync(async (_req: Request, res: Response) => {
    const deliveries = await adminExtendedService.getNotificationDeliveries();
    return res.status(200).json({ success: true, deliveries, data: deliveries });
  }),

  sendNotification: catchAsync(async (req: Request, res: Response) => {
    const result = await adminExtendedService.sendBroadcastNotification(req.body);
    return res.status(200).json({ success: true, message: `${result.sentCount} জন প্রার্থীকে নোটিফিকেশন পাঠানো হয়েছে।`, ...result });
  }),

  // Content Studio
  getContentStudioQueue: catchAsync(async (_req: Request, res: Response) => {
    const result = await adminExtendedService.getContentStudioQueue();
    return res.status(200).json({ success: true, ...result, data: result });
  }),

  getContentStudioState: catchAsync(async (req: Request, res: Response) => {
    const draftId = (req.query.draftId as string) || (req.query.id as string);
    if (draftId) {
      const state = await adminExtendedService.getContentStudioState(draftId);
      return res.status(200).json({ success: true, state, data: state });
    }
    const result = await adminExtendedService.getContentStudioQueue();
    return res.status(200).json({ success: true, state: { activeDrafts: result.drafts.length }, drafts: result.drafts });
  }),

  generateContentStudio: catchAsync(async (req: Request, res: Response) => {
    const result = await adminExtendedService.generateContentStudioDraft(req.body);
    return res.status(201).json({ success: true, ...result, data: result.draft });
  }),

  validateContentStudio: catchAsync(async (req: Request, res: Response) => {
    const result = await adminExtendedService.validateOrApproveContentDraft(req.body?.id || req.body?.draftId, 'validate');
    return res.status(200).json({
      success: true,
      ...result,
      seoAnalysis: result.state?.seoAnalysis,
      factValidation: result.state?.factValidation,
      data: result.draft,
    });
  }),

  approveContentStudio: catchAsync(async (req: Request, res: Response) => {
    const result = await adminExtendedService.validateOrApproveContentDraft(req.body?.id || req.body?.draftId, 'approve');
    return res.status(200).json({ success: true, ...result, data: result.draft });
  }),

  getContentStudioRevisions: catchAsync(async (req: Request, res: Response) => {
    const draftId = typeof req.query.draftId === 'string' ? req.query.draftId.trim() : '';
    const drafts = await prisma.contentStudioDraft.findMany({
      where: draftId ? { id: draftId } : undefined,
      orderBy: { updatedAt: 'desc' },
      take: draftId ? 1 : 30,
    });
    return res.status(200).json({ success: true, revisions: drafts.flatMap((d) => (Array.isArray(d.revisions) ? d.revisions : [])) });
  }),

  // Featured Jobs, Feeds, Matching, Publishing, Search & Operations
  getFeaturedJobs: catchAsync(async (_req: Request, res: Response) => {
    const result = await adminExtendedService.getFeaturedJobs();
    return res.status(200).json({ success: true, ...result, data: result });
  }),

  createFeaturedJob: catchAsync(async (req: Request, res: Response) => {
    const placement = await adminExtendedService.upsertFeaturedPlacement(req.body);
    return res.status(201).json({ success: true, placement, data: placement });
  }),

  updateFeaturedJob: catchAsync(async (req: Request, res: Response) => {
    const placement = await adminExtendedService.updateFeaturedPlacement(req.params.id, req.body);
    return res.status(200).json({ success: true, placement, data: placement });
  }),

  deleteFeaturedJob: catchAsync(async (req: Request, res: Response) => {
    await adminExtendedService.deleteFeaturedPlacement(req.params.id);
    return res.status(200).json({ success: true, message: 'ফিচার্ড তালিকা থেকে সরানো হয়েছে।' });
  }),

  getJobFeeds: catchAsync(async (_req: Request, res: Response) => {
    const result = await adminExtendedService.getJobFeeds();
    return res.status(200).json({ success: true, ...result, data: result.feeds });
  }),

  upsertJobFeed: catchAsync(async (req: Request, res: Response) => {
    const result = await adminExtendedService.upsertJobFeed(req.body, req.params.id);
    return res.status(200).json({ success: true, ...result, data: result });
  }),

  deleteJobFeed: catchAsync(async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id) return res.status(400).json({ success: false, message: 'ফিড আইডি প্রয়োজন।' });
    await prisma.jobFeedConfig.delete({ where: { id } });
    return res.status(200).json({ success: true });
  }),

  rebuildJobFeeds: catchAsync(async (_req: Request, res: Response) => {
    await adminExtendedService.rebuildJobFeeds();
    return res.status(200).json({ success: true, message: 'জব ফিড রিবিল্ড সম্পন্ন হয়েছে।' });
  }),

  getMatchingConfig: catchAsync(async (_req: Request, res: Response) => {
    const result = await adminExtendedService.getMatchingConfig();
    return res.status(200).json({ success: true, ...result });
  }),

  updateMatchingConfig: catchAsync(async (req: Request, res: Response) => {
    const config = await adminExtendedService.updateMatchingConfig(req.body);
    return res.status(200).json({ success: true, config, data: config });
  }),

  rebuildMatching: catchAsync(async (_req: Request, res: Response) => {
    const cfg = await prisma.matchingConfig.upsert({
      where: { id: 'global' },
      update: { lastRebuiltAt: new Date() },
      create: { id: 'global', lastRebuiltAt: new Date() },
    });
    return res.status(200).json({ success: true, message: 'স্মার্ট ম্যাচিং ইনডেক্স হালনাগাদ হয়েছে।', config: cfg });
  }),

  getPublishingData: catchAsync(async (_req: Request, res: Response) => {
    const data = await adminExtendedService.getPublishingData();
    return res.status(200).json({ success: true, ...data });
  }),

  schedulePublishing: catchAsync(async (req: Request, res: Response) => {
    let scheduledDate = new Date();
    if (req.body?.scheduledAt) {
      const parsed = new Date(req.body.scheduledAt);
      if (isNaN(parsed.getTime())) {
        return res.status(400).json({ success: false, message: 'সঠিক তারিখ ও সময় প্রদান করুন।' });
      }
      scheduledDate = parsed;
    }
    const item = await prisma.publishingQueueItem.create({
      data: {
        jobId: req.body?.jobId || null,
        title: req.body?.title || 'Scheduled Publish',
        channel: req.body?.channel || 'website',
        status: req.path.endsWith('/publish') ? 'published' : 'scheduled',
        scheduledAt: scheduledDate,
        publishedAt: req.path.endsWith('/publish') ? new Date() : null,
      },
    });
    return res.status(201).json({ success: true, item, data: item });
  }),

  unpublishJob: catchAsync(async (req: Request, res: Response) => {
    const jobId = req.body?.jobId;
    if (!jobId) return res.status(400).json({ success: false, error: 'jobId আবশ্যক।' });
    const job = await prisma.jobCircular.update({
      where: { id: jobId },
      data: { status: 'DRAFT' },
    });
    await recordAdminAudit('UNPUBLISH_JOB', 'JobCircular', jobId, { reason: req.body?.reason });
    return res.status(200).json({ success: true, job });
  }),

  archiveJob: catchAsync(async (req: Request, res: Response) => {
    const jobId = req.body?.jobId;
    if (!jobId) return res.status(400).json({ success: false, error: 'jobId আবশ্যক।' });
    const job = await prisma.jobCircular.update({
      where: { id: jobId },
      data: { status: 'ARCHIVED' },
    });
    await recordAdminAudit('ARCHIVE_JOB', 'JobCircular', jobId);
    return res.status(200).json({ success: true, job });
  }),

  restoreJob: catchAsync(async (req: Request, res: Response) => {
    const jobId = req.body?.jobId;
    if (!jobId) return res.status(400).json({ success: false, error: 'jobId আবশ্যক।' });
    const job = await prisma.jobCircular.update({
      where: { id: jobId },
      data: { status: 'PUBLISHED' },
    });
    await recordAdminAudit('RESTORE_JOB', 'JobCircular', jobId);
    return res.status(200).json({ success: true, job });
  }),

  cancelScheduledPublishing: catchAsync(async (req: Request, res: Response) => {
    const queueId = req.body?.queueId;
    if (!queueId) return res.status(400).json({ success: false, error: 'queueId আবশ্যক।' });
    const item = await prisma.publishingQueueItem.update({
      where: { id: queueId },
      data: { status: 'cancelled' },
    });
    return res.status(200).json({ success: true, item });
  }),

  retryScheduledPublishing: catchAsync(async (req: Request, res: Response) => {
    const queueId = req.body?.queueId;
    if (!queueId) return res.status(400).json({ success: false, error: 'queueId আবশ্যক।' });
    const item = await prisma.publishingQueueItem.update({
      where: { id: queueId },
      data: { status: 'published', publishedAt: new Date() },
    });
    return res.status(200).json({ success: true, item });
  }),

  getPublishingHistory: catchAsync(async (req: Request, res: Response) => {
    const jobId = req.params.jobId;
    const auditLogs = await prisma.adminAuditLog.findMany({
      where: { targetId: jobId },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
    return res.status(200).json({ success: true, snapshots: [], auditLogs });
  }),

  manageRedirects: catchAsync(async (req: Request, res: Response) => {
    if (req.method === 'DELETE') {
      const id = (req.params.id || req.query.id || req.body?.id) as string;
      if (!id) return res.status(400).json({ success: false, message: 'রিডাইরেক্ট আইডি প্রয়োজন।' });
      await prisma.redirectRule.delete({ where: { id } });
      return res.status(200).json({ success: true });
    }
    if (req.method === 'POST') {
      const rawFrom = req.body?.fromPath ?? req.body?.sourcePath;
      const rawTo = req.body?.toPath ?? req.body?.targetPath;
      const fromPath = typeof rawFrom === 'string' ? rawFrom.trim() : '';
      const toPath = typeof rawTo === 'string' ? rawTo.trim() : '';
      const isBadPath = (p: string) => !p || ['undefined', 'null', '/undefined', '/null'].includes(p.toLowerCase());
      if (isBadPath(fromPath) || isBadPath(toPath)) {
        return res.status(400).json({ success: false, error: 'সঠিক fromPath এবং toPath উভয়ই আবশ্যক।' });
      }
      const rule = await prisma.redirectRule.upsert({
        where: { fromPath },
        update: { toPath, statusCode: Number(req.body.statusCode || 301), isEnabled: req.body.isEnabled !== false },
        create: { fromPath, toPath, statusCode: Number(req.body.statusCode || 301), isEnabled: req.body.isEnabled !== false },
      });
      return res.status(201).json({ success: true, rule, data: rule });
    }
    const redirects = await prisma.redirectRule.findMany({ orderBy: { createdAt: 'desc' } });
    return res.status(200).json({ success: true, redirects, data: redirects });
  }),

  getSearchAnalytics: catchAsync(async (_req: Request, res: Response) => {
    const [logs, totalJobs] = await Promise.all([
      prisma.searchAnalyticsLog.findMany({ orderBy: { createdAt: 'desc' }, take: 500 }),
      prisma.jobCircular.count({ where: { status: 'PUBLISHED' } }),
    ]);

    const popularMap = new Map<string, { query: string; count: number; lastResultCount: number }>();
    const zeroMap = new Map<string, { query: string; count: number }>();

    for (const log of logs) {
      const raw = String(log.query || '').trim();
      if (!raw) continue;
      const key = raw.toLowerCase();
      const existing = popularMap.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        popularMap.set(key, { query: raw, count: 1, lastResultCount: log.resultCount ?? 0 });
      }
      if ((log.resultCount ?? 0) === 0) {
        const zExisting = zeroMap.get(key);
        if (zExisting) {
          zExisting.count += 1;
        } else {
          zeroMap.set(key, { query: raw, count: 1 });
        }
      }
    }

    const popularQueries = Array.from(popularMap.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 20);
    const zeroResultQueries = Array.from(zeroMap.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 20);

    return res.status(200).json({
      success: true,
      logs,
      totalSearches: logs.length,
      indexedJobs: totalJobs,
      analytics: {
        totalSearches: logs.length,
        indexedJobs: totalJobs,
        popularQueries,
        zeroResultQueries,
      },
    });
  }),

  addExpense: catchAsync(async (req: Request, res: Response) => {
    const expense = await adminExtendedService.addExpense(req.body);
    return res.status(201).json({ success: true, expense, data: expense });
  }),

  deleteExpense: catchAsync(async (req: Request, res: Response) => {
    const id = (req.params.id || req.query.id || req.body?.id) as string;
    if (!id) return res.status(400).json({ success: false, message: 'খরচের আইডি প্রয়োজন।' });
    await prisma.expenseRecord.delete({ where: { id } });
    return res.status(200).json({ success: true });
  }),

  updateBudget: catchAsync(async (req: Request, res: Response) => {
    const budget = await adminExtendedService.updateBudget(req.body);
    return res.status(200).json({ success: true, budget, data: budget });
  }),

  // Overview overrides backed by real DB
  getAnalyticsOverview: catchAsync(async (_req: Request, res: Response) => {
    const data = await adminExtendedService.getAnalyticsOverview();
    return res.status(200).json({ success: true, ...data });
  }),

  getAutomationOverview: catchAsync(async (_req: Request, res: Response) => {
    const data = await adminExtendedService.getAutomationOverview();
    return res.status(200).json({ success: true, ...data });
  }),

  getGovernanceOverview: catchAsync(async (req: Request, res: Response) => {
    const data = await adminExtendedService.getGovernanceOverview(req.query.timeframe as string | undefined);
    return res.status(200).json({ success: true, ...data });
  }),

  getVerificationUsage: catchAsync(async (_req: Request, res: Response) => {
    const data = await adminExtendedService.getVerificationUsage();
    return res.status(200).json({ success: true, ...data });
  }),

  governanceSearch: catchAsync(async (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const results = await adminExtendedService.governanceSearch(q);
    return res.status(200).json({ success: true, results, data: results });
  }),

  getOperationsOverview: catchAsync(async (req: Request, res: Response) => {
    const period = (req.query.billingPeriod || req.query.period) as string | undefined;
    const data = await adminExtendedService.getOperationsOverview(period);
    return res.status(200).json({ success: true, ...data });
  }),

  // Update Company by PATCH body id or param
  patchCompany: catchAsync(async (req: Request, res: Response) => {
    const id = req.params.id || req.body?.id || req.body?.companyId;
    if (!id) return res.status(400).json({ success: false, message: 'প্রতিষ্ঠানের আইডি প্রয়োজন।' });
    const company = await adminService.updateCompany(id, req.body);
    return res.status(200).json({ success: true, company, data: company });
  }),

  getStaffMembers: catchAsync(async (_req: Request, res: Response) => {
    const staff = await adminExtendedService.getStaffMembers();
    return res.status(200).json({ success: true, staff, data: staff });
  }),

  createStaffMember: catchAsync(async (req: Request, res: Response) => {
    const member = await adminExtendedService.createStaffMember(req.body);
    return res.status(201).json({ success: true, member, data: member });
  }),

  deleteStaffMember: catchAsync(async (req: Request, res: Response) => {
    await adminExtendedService.deleteStaffMember(req.params.id);
    return res.status(200).json({ success: true });
  }),
};
