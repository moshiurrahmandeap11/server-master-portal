import { Router } from 'express';
import { adminController } from './admin.controller';
import { adminExtendedController } from './admin.extended.controller';
import { adminContentRouter } from './admin.content.controller';
import { applicationController } from '../application/application.controller';
import { checkAuth } from '../../middleware/checkAuth';
import { catchAsync } from '../../shared/catchAsync';
import { UserRole } from '../../../generated/prisma';
import { applicantCopyUpload, circularPdfUpload, documentUpload, mediaUpload } from '../../utils/upload';
import { documentController } from '../candidate/document.controller';
import { authController } from '../auth/auth.controller';
import { authValidation } from '../auth/auth.validation';
import { validateRequest } from '../../middleware/validateRequest';
import { authRateLimiter } from '../../middleware/rateLimiter';

const router = Router();

const withAdminScope = (req: any, _res: any, next: any) => {
  req.query = { ...(req.query || {}), scope: 'admin' };
  next();
};

// Isolated Admin Auth endpoints (uses cs_admin_access_token & cs_admin_refresh_token)
router.post('/auth/login', authRateLimiter, withAdminScope, validateRequest(authValidation.login), authController.login);
router.post('/auth/refresh-token', withAdminScope, authController.refreshToken);
router.post('/auth/logout', withAdminScope, authController.logout);
router.get('/auth/me', withAdminScope, checkAuth(UserRole.ADMIN, UserRole.OPERATOR), authController.getMe);

// Allow restoring preserved admin backup session cookie while currently impersonating candidate
router.delete('/impersonate', adminController.stopImpersonation);

// Admin and Operator guard
router.use(checkAuth(UserRole.ADMIN, UserRole.OPERATOR));

// Dashboard Stats & Candidate Management
router.get('/stats', adminController.getStats);
router.get('/candidates', adminController.getCandidates);
router.post('/candidates', checkAuth(UserRole.ADMIN), adminExtendedController.createCandidate);
router.patch('/candidates', adminExtendedController.updateCandidate);
router.get('/candidates/:id', adminController.getCandidateById);
router.patch('/candidates/:id', adminExtendedController.updateCandidate);
router.put('/candidates/:id', adminExtendedController.updateCandidate);
router.delete('/candidates/:id', checkAuth(UserRole.ADMIN), adminExtendedController.deleteCandidate);

// Applications & Applicant Copy Upload
router.get('/applications', adminController.getApplications);
router.get('/applications/:id/messages', applicationController.getApplicationMessages);
router.post('/applications/:id/messages', applicationController.postApplicationMessage);
router.put('/applications/:id/status', adminController.updateApplicationStatus);
router.patch('/applications/:id', adminController.updateApplicationStatus);
router.post('/applications/:id/send-email', catchAsync(async (req, res) => {
  const { prisma } = await import('../../lib/prisma');
  const { sendEmailSafely } = await import('../../utils/mailer');
  const id = String(req.params.id || '').trim();
  if (!id) {
    return res.status(400).json({ success: false, error: 'আবেদন আইডি প্রয়োজন।' });
  }

  const app = await prisma.applicationRequest.findUnique({
    where: { id },
    include: {
      candidate: { select: { name: true, nameBn: true, email: true } },
      job: { select: { title: true, titleBn: true, organization: true } },
    },
  });

  if (!app) {
    return res.status(404).json({ success: false, error: 'আবেদন পাওয়া যায়নি।' });
  }

  const recipientEmail = String(req.body?.email || app.candidate?.email || '').trim();
  if (!recipientEmail || !recipientEmail.includes('@')) {
    return res.status(400).json({
      success: false,
      error: 'প্রার্থীর প্রোফাইলে কোনো বৈধ ইমেইল ঠিকানা যুক্ত নেই।',
    });
  }

  const esc = (v: unknown) =>
    String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const candidateName = app.candidate?.name || app.candidate?.nameBn || 'প্রার্থী';
  const jobTitle = app.job?.titleBn || app.job?.title || 'চাকরি আবেদন';
  const organization = app.job?.organization || '';
  const trackingId = String(req.body?.trackingId || app.teletalkUserId || app.corporateTrackingId || '').trim();
  const password = String(req.body?.password || '').trim();
  const slipUrl = String(req.body?.pdfUrl || app.applicantCopyPdfUrl || '').trim();
  const totalAmount = Number(app.totalPaid ?? (Number(app.govtFee || 0) + Number(app.serviceFee || 0)));
  const trxId = app.transactionId || '';
  const statusLabel =
    app.status === 'COMPLETED'
      ? 'আবেদন সম্পন্ন ও ডেলিভার্ড'
      : app.status === 'PROCESSING' || app.status === 'PAYMENT_COMPLETED'
      ? 'প্রসেসিং চলমান'
      : app.status === 'PENDING'
      ? 'পেমেন্ট যাচাইয়ের অপেক্ষায়'
      : 'বাতিল';

  const subject = `চাকরি সেবা — "${jobTitle}" আবেদনের আপডেট ও রসিদ (${app.id})`;
  const text = [
    `আসসালামু আলাইকুম ${candidateName},`,
    '',
    `চাকরি সেবা থেকে জানানো যাচ্ছে যে আপনার "${jobTitle}" (রসিদ নং: CS-${app.id}) আবেদনের বর্তমান অবস্থা: ${statusLabel}।`,
    organization ? `প্রতিষ্ঠান: ${organization}` : '',
    `মোট পরিশোধিত ফি: ৳${totalAmount} (${app.paymentMethod || 'N/A'}${trxId ? `, TrxID: ${trxId}` : ''})`,
    trackingId ? `ইউজার/ট্র্যাকিং আইডি: ${trackingId}` : '',
    password ? `পাসওয়ার্ড/পিন: ${password}` : '',
    slipUrl ? `অফিশিয়াল স্লিপ: ${slipUrl}` : '',
    '',
    'ধন্যবাদ,',
    'চাকরি সেবা টিম',
  ]
    .filter(Boolean)
    .join('\n');

  const html = `
    <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background: #ffffff;">
      <div style="background: #065f46; color: #ffffff; padding: 20px 24px;">
        <h2 style="margin: 0; font-size: 18px;">চাকরি সেবা (Chakri Sheba)</h2>
        <p style="margin: 4px 0 0; font-size: 12px; opacity: 0.9;">আবেদন আপডেট ও পেমেন্ট রসিদ — CS-${esc(app.id)}</p>
      </div>
      <div style="padding: 24px; color: #1e293b; font-size: 14px; line-height: 1.6;">
        <p style="margin-top: 0;">আসসালামু আলাইকুম <strong>${esc(candidateName)}</strong>,</p>
        <p>আপনার <strong>${esc(jobTitle)}</strong>${organization ? ` (${esc(organization)})` : ''} আবেদনের সর্বশেষ তথ্য নিচে দেওয়া হলো:</p>
        <table style="width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 13px;">
          <tr><td style="padding: 8px; border: 1px solid #e2e8f0; background: #f8fafc; font-weight: 600;">আবেদন/রসিদ নং</td><td style="padding: 8px; border: 1px solid #e2e8f0;">CS-${esc(app.id)}</td></tr>
          <tr><td style="padding: 8px; border: 1px solid #e2e8f0; background: #f8fafc; font-weight: 600;">বর্তমান অবস্থা</td><td style="padding: 8px; border: 1px solid #e2e8f0;">${esc(statusLabel)}</td></tr>
          <tr><td style="padding: 8px; border: 1px solid #e2e8f0; background: #f8fafc; font-weight: 600;">মোট ফি ও মাধ্যম</td><td style="padding: 8px; border: 1px solid #e2e8f0;">৳${esc(totalAmount)} (${esc(app.paymentMethod || 'N/A')}${trxId ? `, TrxID: ${esc(trxId)}` : ''})</td></tr>
          ${trackingId ? `<tr><td style="padding: 8px; border: 1px solid #e2e8f0; background: #f8fafc; font-weight: 600;">ইউজার/ট্র্যাকিং আইডি</td><td style="padding: 8px; border: 1px solid #e2e8f0; font-family: monospace;">${esc(trackingId)}</td></tr>` : ''}
          ${password ? `<tr><td style="padding: 8px; border: 1px solid #e2e8f0; background: #f8fafc; font-weight: 600;">পাসওয়ার্ড / পিন</td><td style="padding: 8px; border: 1px solid #e2e8f0; font-family: monospace;">${esc(password)}</td></tr>` : ''}
        </table>
        ${slipUrl ? `<p><a href="${esc(slipUrl)}" style="display: inline-block; padding: 10px 18px; background: #047857; color: #ffffff; text-decoration: none; border-radius: 8px; font-weight: 600;">অফিশিয়াল স্লিপ ডাউনলোড করুন</a></p>` : ''}
        <p style="margin-bottom: 0; color: #64748b; font-size: 12px;">ধন্যবাদ,<br/>চাকরি সেবা টিম</p>
      </div>
    </div>
  `;

  const sent = await sendEmailSafely({ to: recipientEmail, subject, html, text });
  if (!sent) {
    return res.status(500).json({
      success: false,
      error: 'ইমেইল পাঠানো সম্ভব হয়নি। সার্ভারের SMTP বা Resend কনফিগারেশন যাচাই করুন।',
    });
  }

  return res.status(200).json({
    success: true,
    email: recipientEmail,
    message: `প্রার্থীর ইমেইলে (${recipientEmail}) তথ্য সফলভাবে পাঠানো হয়েছে!`,
  });
}));
router.post('/upload-applicant-copy', applicantCopyUpload.single('file'), adminExtendedController.uploadApplicantCopy);

// Jobs CRUD & AI Generator
router.get('/jobs', adminController.getJobs);
router.get('/jobs/:id', adminController.getJobById);
router.get('/jobs/:id/matching-candidates', adminController.getJobMatchingCandidates);
router.get('/jobs/:id/matched-candidates', adminController.getJobMatchingCandidates);
router.post('/jobs/:id/social-post', checkAuth(UserRole.ADMIN), adminExtendedController.triggerJobSocialPost);
router.post('/jobs', adminController.createJob);
router.put('/jobs', adminController.updateJob);
router.patch('/jobs', adminController.bulkUpdateJobStatus);
router.delete('/jobs', adminController.bulkDeleteJobs);
router.put('/jobs/:id', adminController.updateJob);
router.patch('/jobs/:id', adminController.updateJob);
router.delete('/jobs/:id', adminController.deleteJob);
router.post('/ai/generate-job-content', adminExtendedController.generateJobContentAi);

// Categories CRUD
router.get('/categories', adminController.getCategories);
router.post('/categories', adminController.createCategory);
router.post('/categories/bulk-assign', adminExtendedController.bulkAssignCategory);
router.put('/categories/:id', adminController.updateCategory);
router.patch('/categories/:id', adminController.updateCategory);
router.delete('/categories/:id', adminController.deleteCategory);

// Collector / Spider & Drafts
router.post('/collector/sync', adminExtendedController.syncCollector);
router.post('/drafts/action', adminController.handleDraftAction);
router.get('/spider/gemini-browser', adminController.getSpiderGeminiBrowser);
router.post('/spider/gemini-browser', adminController.postSpiderGeminiBrowser);
router.post('/spider/upload-pdf-parse', circularPdfUpload.single('file'), adminController.uploadCircularPdfAndParse);
router.post('/gemini/parse-circular', adminController.parseCircularWithGemini);

// Sources & Crawlers
router.get('/sources/runs', adminController.getSourceRuns);
router.get('/sources/drafts', adminController.getSourceDrafts);
router.post('/sources/drafts', adminController.handleDraftAction);
router.post('/sources/drafts/:id/publish', adminController.publishDraft);
router.post('/sources/run', adminController.runSourceSpider);
router.post('/sources/run-all', adminController.runAllSources);
router.post('/sources/:id/run', adminController.runSourceSpider);
router.post('/sources/:id/test', adminController.testSource);
router.post('/sources/:id/toggle', adminController.toggleSource);
router.post('/sources/:id/ingest', adminController.ingestSource);
router.get('/sources', adminController.getSources);
router.post('/sources', adminController.createSource);
router.put('/sources/:id', adminController.updateSource);
router.delete('/sources/:id', adminController.deleteSource);

// Verification Hub & Certificates Queue
router.post('/verification/run', adminController.runVerification);
router.post('/verification/:id/approve', adminController.approveVerification);
router.post('/verification/:id/reject', adminController.rejectVerification);
router.post('/verification/:id/resolve-conflict', adminController.resolveConflict);
router.post('/verification/:id/correct-field', adminController.correctField);
router.get('/verification/usage', adminExtendedController.getVerificationUsage);
router.get('/certificates/queue', adminExtendedController.getCertificatesQueue);
router.post('/certificates/verify', adminExtendedController.verifyCertificate);
router.get('/documents', adminExtendedController.getCertificatesQueue);
router.post('/documents/verify', adminExtendedController.verifyCertificate);
router.patch('/documents/:id', adminExtendedController.verifyCertificate);
router.post('/candidates/:id/documents', documentUpload.single('file'), documentController.adminUploadDocument);

// Testing Spider Hub
router.get('/testing/runs', adminController.getTestingRuns);
router.post('/testing/runs', adminController.executeTestingRun);
router.get('/testing/personas', adminController.getTestingPersonas);

// Companies
router.get('/companies', adminController.getCompanies);
router.post('/companies', adminController.createCompany);
router.patch('/companies', adminExtendedController.patchCompany);
router.put('/companies/:id', adminController.updateCompany);
router.patch('/companies/:id', adminExtendedController.patchCompany);
router.delete('/companies/:id', adminController.deleteCompany);

// Coupons & Raffles
router.get('/coupons', adminController.getCoupons);
router.post('/coupons', adminController.createCoupon);
router.patch('/coupons/:id', adminExtendedController.updateCoupon);
router.delete('/coupons/:id', adminController.deleteCoupon);
router.get('/raffles', adminController.getRaffles);
router.post('/raffles', adminController.createRaffle);
router.patch('/raffles/:id', adminExtendedController.updateRaffle);
router.delete('/raffles', adminExtendedController.deleteRaffle);
router.delete('/raffles/:id', adminExtendedController.deleteRaffle);

// Pages & CMS
router.get('/pages', adminController.getPages);
router.post('/pages', adminController.createPage);
router.put('/pages/:id', adminController.updatePage);
router.delete('/pages/:id', adminController.deletePage);

// Media (upload, update, query/param delete)
router.get('/media', adminController.getMedia);
router.post('/media', mediaUpload.single('file'), adminExtendedController.createMedia);
router.patch('/media', adminExtendedController.updateMedia);
router.patch('/media/:id', adminExtendedController.updateMedia);
router.delete('/media', adminExtendedController.deleteMediaQueryOrParam);
router.delete('/media/:id', adminExtendedController.deleteMediaQueryOrParam);

// Settings
router.get('/settings', adminController.getPlatformSettings);
router.put('/settings', checkAuth(UserRole.ADMIN), adminController.updatePlatformSettings);
router.patch('/settings', checkAuth(UserRole.ADMIN), adminController.updatePlatformSettings);
router.get('/social-autopost', checkAuth(UserRole.ADMIN), adminExtendedController.getSocialAutoPostSettings);
router.put('/social-autopost', checkAuth(UserRole.ADMIN), adminExtendedController.updateSocialAutoPostSettings);
router.patch('/social-autopost', checkAuth(UserRole.ADMIN), adminExtendedController.updateSocialAutoPostSettings);
router.post('/social-autopost/test', checkAuth(UserRole.ADMIN), adminExtendedController.testSocialAutoPost);

// Audit & Impersonation
router.get('/audit', adminController.getAudit);
router.post('/audit', adminController.postAudit);
router.get('/audit-logs', adminController.getAuditLogs);
router.post('/impersonate', adminController.impersonateCandidate);

// Wallet Transactions
router.get('/wallet-transactions', adminController.getWalletTransactions);
router.patch('/wallet-transactions', checkAuth(UserRole.ADMIN), adminExtendedController.updateWalletTransaction);
router.patch('/wallet-transactions/:id', checkAuth(UserRole.ADMIN), adminExtendedController.updateWalletTransaction);
router.post('/wallet-transactions/:id/approve', checkAuth(UserRole.ADMIN), adminExtendedController.approveWalletTransaction);
router.post('/wallet-transactions/:id/reject', checkAuth(UserRole.ADMIN), adminExtendedController.rejectWalletTransaction);

// Job Reports & Support Tickets
router.get('/reports', adminExtendedController.getJobReportsExtended);
router.get('/job-reports', adminExtendedController.getJobReportsExtended);
router.put('/reports/:id', adminController.updateJobReportStatus);
router.put('/job-reports/:id', adminController.updateJobReportStatus);
router.patch('/job-reports', adminExtendedController.patchJobReport);
router.patch('/job-reports/:id', adminExtendedController.patchJobReport);
router.get('/support-tickets', adminExtendedController.getSupportTickets);
router.patch('/support-tickets', adminExtendedController.updateSupportTicket);
router.patch('/support-tickets/:id', adminExtendedController.updateSupportTicket);

// Deadlines, Monitoring, Changes & Notifications
router.get('/deadlines', adminExtendedController.getDeadlines);
router.post('/monitoring/run', adminExtendedController.runMonitoring);
router.get('/circular-changes', adminExtendedController.getCircularChanges);
router.post('/circular-changes', adminExtendedController.createCircularChange);
router.post('/circular-changes/:id', adminExtendedController.resolveCircularChange);
router.post('/circular-changes/:id/apply', adminExtendedController.resolveCircularChange);
router.post('/circular-changes/:id/dismiss', adminExtendedController.resolveCircularChange);
router.get('/notifications/deliveries', adminExtendedController.getNotificationDeliveries);
router.post('/notifications/send', adminExtendedController.sendNotification);

// Content Studio
router.get('/content-studio/queue', adminExtendedController.getContentStudioQueue);
router.get('/content-studio/state', adminExtendedController.getContentStudioState);
router.post('/content-studio/generate', adminExtendedController.generateContentStudio);
router.post('/content-studio/validate', adminExtendedController.validateContentStudio);
router.post('/content-studio/approve', adminExtendedController.approveContentStudio);
router.get('/content-studio/revisions', adminExtendedController.getContentStudioRevisions);

// Featured Jobs, Job Feeds, Job Matching & Publishing
router.get('/featured-jobs', adminExtendedController.getFeaturedJobs);
router.post('/featured-jobs', adminExtendedController.createFeaturedJob);
router.patch('/featured-jobs/:id', adminExtendedController.updateFeaturedJob);
router.delete('/featured-jobs/:id', adminExtendedController.deleteFeaturedJob);
router.get('/job-feeds', adminExtendedController.getJobFeeds);
router.post('/job-feeds', adminExtendedController.upsertJobFeed);
router.patch('/job-feeds/:id', adminExtendedController.upsertJobFeed);
router.delete('/job-feeds/:id', adminExtendedController.deleteJobFeed);
router.post('/job-feeds/rebuild', adminExtendedController.rebuildJobFeeds);
router.get('/job-matching/config', adminExtendedController.getMatchingConfig);
router.put('/job-matching/config', adminExtendedController.updateMatchingConfig);
router.patch('/job-matching/config', adminExtendedController.updateMatchingConfig);
router.get('/job-matching/health', adminExtendedController.getMatchingConfig);
router.post('/job-matching/rebuild', adminExtendedController.rebuildMatching);
router.get('/publishing/queue', adminExtendedController.getPublishingData);
router.get('/publishing/analytics', adminExtendedController.getPublishingData);
router.post('/publishing/schedule', adminExtendedController.schedulePublishing);
router.post('/publishing/publish', adminExtendedController.schedulePublishing);
router.post('/publishing/unpublish', adminExtendedController.unpublishJob);
router.post('/publishing/archive', adminExtendedController.archiveJob);
router.post('/publishing/restore', adminExtendedController.restoreJob);
router.post('/publishing/cancel-schedule', adminExtendedController.cancelScheduledPublishing);
router.post('/publishing/retry', adminExtendedController.retryScheduledPublishing);
router.get('/publishing/history/:jobId', adminExtendedController.getPublishingHistory);
router.get('/publishing/redirects', adminExtendedController.manageRedirects);
router.post('/publishing/redirects', adminExtendedController.manageRedirects);
router.delete('/publishing/redirects', adminExtendedController.manageRedirects);
router.delete('/publishing/redirects/:id', adminExtendedController.manageRedirects);
router.get('/publishing/seo', adminExtendedController.getPublishingData);

// Real Analytics, Automation, Governance, Search & Operations
router.get('/analytics/overview', adminExtendedController.getAnalyticsOverview);
router.get('/analytics/data-quality', adminExtendedController.getAnalyticsOverview);
router.get('/search/analytics', adminExtendedController.getSearchAnalytics);
router.get('/governance/search', adminExtendedController.governanceSearch);
router.get('/automation/overview', adminExtendedController.getAutomationOverview);
router.get('/automation/rules', adminExtendedController.getAutomationOverview);
router.get('/automation/tasks', adminController.getAutomationTasks);
router.post('/automation/tasks', adminController.postAutomationTasks);
router.patch('/automation/tasks', adminController.patchAutomationTasks);
router.get('/governance/overview', adminExtendedController.getGovernanceOverview);
router.get('/governance/health', adminExtendedController.getGovernanceOverview);
router.get('/operations/expenses', adminExtendedController.getOperationsOverview);
router.post('/operations/expenses', adminExtendedController.addExpense);
router.delete('/operations/expenses', adminExtendedController.deleteExpense);
router.delete('/operations/expenses/:id', adminExtendedController.deleteExpense);
router.get('/operations/budget', adminExtendedController.getOperationsOverview);
router.post('/operations/budget', adminExtendedController.updateBudget);
router.get('/operations/usage', adminExtendedController.getOperationsOverview);

// Staff & Roles Management
router.get('/staff', adminExtendedController.getStaffMembers);
router.post('/staff', checkAuth(UserRole.ADMIN), adminExtendedController.createStaffMember);
router.delete('/staff/:id', checkAuth(UserRole.ADMIN), adminExtendedController.deleteStaffMember);

// Dynamic Content, Exam, Review & Organization CRUD
router.use('/', adminContentRouter);

// Unified Admin Module Endpoints (prevent 404s on secondary admin tabs)
router.get('/analytics', adminExtendedController.getAnalyticsOverview);
router.get('/seo', adminExtendedController.getPublishingData);
router.post('/seo/indexnow', adminExtendedController.triggerIndexNow);
router.post('/indexnow', adminExtendedController.triggerIndexNow);
router.get('/publishing/analytics', adminExtendedController.getPublishingData);
router.get('/health', adminExtendedController.getGovernanceOverview);
router.get('/roles', adminExtendedController.getStaffMembers);
router.get('/operators', adminExtendedController.getStaffMembers);
router.get('/ai', adminExtendedController.getGovernanceOverview);
router.get('/automation', adminExtendedController.getGovernanceOverview);
router.get('/builder', adminController.getPages);
router.get('/content-studio', adminController.getPages);
router.get('/sections', adminController.getPages);
router.get('/backups', catchAsync(async (_req, res) => {
  const { prisma } = await import('../../lib/prisma');
  const [jobs, candidates, applications, categories] = await Promise.all([
    prisma.jobCircular.count(),
    prisma.candidate.count({ where: { role: { not: 'ADMIN' } } }),
    prisma.applicationRequest.count(),
    prisma.category.count(),
  ]);
  return res.status(200).json({
    success: true,
    backupReady: true,
    counts: { jobs, candidates, applications, categories },
    lastCheckedAt: new Date().toISOString(),
  });
}));
router.get('/sms', catchAsync(async (_req, res) => {
  const { prisma } = await import('../../lib/prisma');
  const totalNotifications = await prisma.notificationItem.count();
  return res.status(200).json({
    success: true,
    gatewayConfigured: Boolean(process.env.SMS_API_KEY),
    totalNotifications,
  });
}));
router.get('/email', adminExtendedController.getNotificationDeliveries);
router.get('/sms/status', (_req, res) => {
  return res.status(200).json({
    success: true,
    provider: process.env.SMS_PROVIDER || 'none',
    configured: Boolean(process.env.SMS_API_KEY),
    status: process.env.SMS_API_KEY ? 'active' : 'not_configured',
  });
});
router.get('/email/status', (_req, res) => {
  return res.status(200).json({
    success: true,
    configured: Boolean(process.env.RESEND_API_KEY || (process.env.SMTP_HOST && process.env.SMTP_USER)),
    provider: process.env.RESEND_API_KEY ? 'resend' : process.env.SMTP_HOST ? 'smtp' : 'none',
  });
});
router.get('/redirects', catchAsync(async (_req, res) => {
  const { prisma } = await import('../../lib/prisma');
  const raw = await prisma.redirectRule.findMany({ orderBy: { createdAt: 'desc' } });
  const redirects = raw.filter(
    (r) =>
      r.fromPath &&
      r.toPath &&
      !['undefined', 'null', '/undefined', '/null'].includes(r.fromPath.trim().toLowerCase()) &&
      !['undefined', 'null', '/undefined', '/null'].includes(r.toPath.trim().toLowerCase()),
  );
  return res.status(200).json({ success: true, redirects, data: redirects });
}));
router.post('/redirects', adminExtendedController.manageRedirects);
router.delete('/redirects', adminExtendedController.manageRedirects);
router.delete('/redirects/:id', adminExtendedController.manageRedirects);

// Security / Private R2 backfill endpoint
router.post('/security/backfill-private-r2', checkAuth(UserRole.ADMIN), adminExtendedController.backfillPrivateR2);
router.get('/referrals', catchAsync(async (_req, res) => {
  const { prisma } = await import('../../lib/prisma');
  const [coupons, raffles] = await Promise.all([
    prisma.coupon.findMany({ take: 20, orderBy: { createdAt: 'desc' } }),
    prisma.raffleCampaign.findMany({ take: 20, orderBy: { createdAt: 'desc' } }),
  ]);
  return res.status(200).json({ success: true, coupons, raffles, data: coupons });
}));
router.get('/news', catchAsync(async (_req, res) => {
  const { prisma } = await import('../../lib/prisma');
  const posts = await prisma.blogPost.findMany({
    where: { kind: { in: ['news', 'blog'] } },
    orderBy: { publishedAt: 'desc' },
    take: 50,
  });
  return res.status(200).json({ success: true, posts, data: posts });
}));
router.get('/blogs', catchAsync(async (_req, res) => {
  const { cmsService } = await import('../cms/cms.service');
  const posts = await cmsService.getContentPosts('blog');
  return res.status(200).json({ success: true, posts, data: posts });
}));
router.get('/guides', catchAsync(async (_req, res) => {
  const { cmsService } = await import('../cms/cms.service');
  const posts = await cmsService.getContentPosts('guide');
  return res.status(200).json({ success: true, posts, data: posts });
}));

export const adminRoutes = router;
