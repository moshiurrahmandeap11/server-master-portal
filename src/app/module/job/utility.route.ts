import { Router, Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { prisma } from '../../lib/prisma';
import { env } from '../../config/env';
import { checkAuth, optionalAuth } from '../../middleware/checkAuth';
import { catchAsync } from '../../shared/catchAsync';
import { JobStatus, UserRole } from '../../../generated/prisma';
import { getR2ObjectBuffer } from '../../utils/r2Storage';
import { jobService } from './job.service';
import { contactController } from '../contact/contact.controller';
import { candidateService } from '../candidate/candidate.service';

const router = Router();

const escapeXml = (str: string) =>
  String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const isSafePublicHttpUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
};

router.get(
  '/pdf-proxy',
  catchAsync(async (req: Request, res: Response) => {
    const rawUrl = String(req.query.url || '').trim();
    const download = req.query.download === '1' || req.query.download === 'true';
    const filename = path.basename(String(req.query.filename || 'circular.pdf')).replace(/[^a-zA-Z0-9._-]/g, '_');

    if (!rawUrl || !isSafePublicHttpUrl(rawUrl)) {
      return res.status(400).json({ success: false, message: 'অবৈধ বা অনিরাপদ পিডিএফ লিংক।' });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const upstream = await fetch(rawUrl, {
        headers: { 'User-Agent': 'ChakriSheba-PDF-Viewer/1.0' },
        signal: controller.signal,
      });
      if (!upstream.ok) {
        return res.status(upstream.status).json({ success: false, message: 'পিডিএফ ফাইল লোড করা যায়নি।' });
      }
      const contentType = upstream.headers.get('content-type') || 'application/pdf';
      if (!contentType.includes('pdf') && !rawUrl.toLowerCase().includes('.pdf')) {
        return res.status(415).json({ success: false, message: 'লিঙ্কটি একটি বৈধ PDF ফাইল নয়।' });
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${filename}"`);
      return res.status(200).send(buf);
    } finally {
      clearTimeout(timeout);
    }
  })
);

router.get(
  '/circulars/:id/:pageFile',
  catchAsync(async (req: Request, res: Response) => {
    const { id } = req.params;
    const job = await prisma.jobCircular.findFirst({
      where: {
        status: JobStatus.PUBLISHED,
        OR: [{ id }, { slug: id }],
      },
    });

    if (!job) {
      return res.status(404).send('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"><text x="40" y="60">Circular Not Found</text></svg>');
    }

    const positions = Array.isArray(job.positions) ? (job.positions as any[]).slice(0, 6) : [];
    const deadlineStr = job.deadline ? new Date(job.deadline).toISOString().split('T')[0] : 'N/A';

    const rowsSvg = positions
      .map((p, idx) => {
        const y = 260 + idx * 54;
        return `
          <rect x="48" y="${y}" width="704" height="44" rx="6" fill="#f8fafc" stroke="#e2e8f0" />
          <text x="64" y="${y + 27}" font-size="14" font-weight="600" fill="#0f172a">${idx + 1}. ${escapeXml(p.title || 'পদবী')}</text>
          <text x="470" y="${y + 27}" font-size="13" fill="#334155">পদ: ${escapeXml(String(p.posts || 1))}</text>
          <text x="580" y="${y + 27}" font-size="13" fill="#047857">ফি: ৳${escapeXml(String(p.govtFee ?? job.officialFee))}</text>
        `;
      })
      .join('');

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="680" viewBox="0 0 800 680">
      <rect width="800" height="680" fill="#ffffff" />
      <rect x="24" y="24" width="752" height="632" rx="12" fill="#ffffff" stroke="#cbd5e1" stroke-width="2" />
      <rect x="24" y="24" width="752" height="100" rx="12" fill="#064e3b" />
      <text x="48" y="68" font-size="22" font-weight="700" fill="#ffffff">${escapeXml(job.organization)}</text>
      <text x="48" y="98" font-size="15" fill="#d1fae5">অফিসিয়াল নিয়োগ সার্কুলার সারসংক্ষেপ • শেষ তারিখ: ${escapeXml(deadlineStr)}</text>
      <text x="48" y="164" font-size="18" font-weight="700" fill="#0f172a">${escapeXml((job.titleBn || job.title).slice(0, 72))}</text>
      <text x="48" y="196" font-size="14" fill="#475569">মোট শূন্যপদ: ${escapeXml(String(job.totalPositions))} টি  |  সরকারি ফি: ৳${escapeXml(String(job.officialFee))}  |  সার্ভিস চার্জ: ৳${escapeXml(String(job.serviceFee))}</text>
      <text x="48" y="240" font-size="15" font-weight="700" fill="#065f46">পদসমূহের তালিকা:</text>
      ${rowsSvg || '<text x="48" y="280" font-size="14" fill="#64748b">বিস্তারিত তথ্যের জন্য অফিসিয়াল বিজ্ঞপ্তি দেখুন।</text>'}
      <text x="48" y="625" font-size="12" fill="#64748b">Chakri Sheba Verified Digital Circular Sheet • ID: ${escapeXml(job.id)}</text>
    </svg>`;

    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.status(200).send(svg);
  })
);

router.get(
  '/download',
  checkAuth(),
  catchAsync(async (req: Request, res: Response) => {
    const fileParam = String(req.query.file || req.query.url || '').trim();
    if (!fileParam) {
      return res.status(400).json({ success: false, message: 'ফাইল পাথ প্রদান করুন।' });
    }

    const normalized = fileParam.replace(/^\/?(api\/)?uploads\//, '');
    const safeSegments = normalized.split('/').filter((s) => s && s !== '.' && s !== '..');
    if (safeSegments.length < 2) {
      return res.status(400).json({ success: false, message: 'অবৈধ ফাইল পাথ।' });
    }

    const folder = safeSegments[0];
    const filename = path.basename(safeSegments[safeSegments.length - 1]);
    const adminUser = (req as any).adminUser;
    const isStaff =
      req.user?.role === UserRole.ADMIN ||
      req.user?.role === UserRole.OPERATOR ||
      adminUser?.role === UserRole.ADMIN ||
      adminUser?.role === UserRole.OPERATOR;

    if (!isStaff) {
      if (folder === 'candidate-documents' && !filename.startsWith(`${req.user?.candidateId}_`)) {
        return res.status(403).json({ success: false, message: 'অনুমতি নেই।' });
      }
      if (folder === 'applicant-copies') {
        const owns = await prisma.applicationRequest.findFirst({
          where: {
            candidateId: req.user?.candidateId,
            OR: [{ applicantCopyPdfUrl: { contains: filename } }, { admitCardUrl: { contains: filename } }],
          },
          select: { id: true },
        });
        if (!owns) {
          return res.status(403).json({ success: false, message: 'অনুমতি নেই।' });
        }
      }
    }

    const targetPath = path.join(env.CHAKRI_UPLOAD_DIR, folder, filename);
    if (fs.existsSync(targetPath)) {
      return res.download(targetPath, filename);
    }

    const r2Buf = await getR2ObjectBuffer(`${folder}/${filename}`);
    if (!r2Buf) {
      return res.status(404).json({ success: false, message: 'ফাইল পাওয়া যায়নি।' });
    }
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    res.setHeader('Content-Type', 'application/octet-stream');
    return res.status(200).send(r2Buf);
  })
);

// GET /api/admit-cards — Candidate's admit cards + public published admit cards
router.get(
  '/admit-cards',
  optionalAuth,
  catchAsync(async (req: Request, res: Response) => {
    const publicCards = await prisma.admitCard.findMany({
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
    let myAdmitCards: any[] = [];
    if (req.user?.candidateId) {
      const apps = await prisma.applicationRequest.findMany({
        where: { candidateId: req.user.candidateId },
        include: {
          job: { select: { title: true, titleBn: true, organization: true } },
          candidate: { select: { name: true, nameBn: true } },
        },
        orderBy: { submittedAt: 'desc' },
        take: 50,
      });
      myAdmitCards = apps.map((a) => ({
        id: a.id,
        trackingNumber: a.trackingNumber,
        rollNumber: a.rollNumber || '',
        positionName: a.positionName,
        postName: a.positionName,
        candidateName: a.candidate?.nameBn || a.candidate?.name || '',
        jobTitle: a.job?.titleBn || a.job?.title || '',
        organization: a.job?.organization || '',
        admitCardUrl: a.admitCardUrl || a.applicantCopyPdfUrl || '',
        status: a.status,
      }));
    }
    return res.status(200).json({
      success: true,
      admitCards: myAdmitCards.length > 0 ? myAdmitCards : publicCards,
      myAdmitCards,
      publicAdmitCards: publicCards,
      data: myAdmitCards.length > 0 ? myAdmitCards : publicCards,
    });
  }),
);

// GET /api/support — Candidate support tickets or public support channels
router.get(
  '/support',
  optionalAuth,
  catchAsync(async (req: Request, res: Response) => {
    let tickets: any[] = [];
    if (req.user?.candidateId) {
      const cand = await prisma.candidate.findUnique({
        where: { id: req.user.candidateId },
        select: { phone: true, email: true },
      });
      if (cand?.phone || cand?.email) {
        tickets = await prisma.contactMessage.findMany({
          where: {
            OR: [
              ...(cand.phone ? [{ phone: cand.phone }] : []),
              ...(cand.email ? [{ email: cand.email }] : []),
            ],
          },
          orderBy: { createdAt: 'desc' },
          take: 20,
        });
      }
    }
    return res.status(200).json({
      success: true,
      tickets,
      supportChannels: {
        email: 'support@moshiur.pro',
        trackUrl: '/contact?tab=track',
      },
      data: tickets,
    });
  }),
);

// POST /api/support — Submit support ticket (alias of /contact with authenticated candidate autofill & 24h cooldown)
router.post(
  '/support',
  optionalAuth,
  catchAsync(async (req: Request, res: Response, next) => {
    if (req.user?.candidateId && (!req.body?.name || !req.body?.phone || !req.body?.email)) {
      const cand = await prisma.candidate.findUnique({
        where: { id: req.user.candidateId },
        select: { name: true, nameBn: true, phone: true, email: true },
      });
      if (cand) {
        req.body = {
          ...req.body,
          name: req.body?.name || cand.nameBn || cand.name || 'Candidate',
          phone: req.body?.phone || cand.phone || '',
          email: req.body?.email || cand.email || '',
        };
      }
    }
    return contactController.submitMessage(req, res, next);
  }),
);

// POST /api/job-reports — Submit job circular report (REQ-1 unique userId + jobId -> 409)
router.post(
  '/job-reports',
  optionalAuth,
  catchAsync(async (req: Request, res: Response) => {
    const { jobId, jobTitle, jobUrl, issueType, issueLabel, reason, details, description, reporterName, reporterPhone, reporterEmail } = req.body || {};
    const finalIssueType = issueType || reason || 'other';
    const finalDetails = details || description || reason || '';
    if (!finalIssueType && !finalDetails) {
      return res.status(400).json({ success: false, message: 'সমস্যার ধরন ও বিবরণ প্রদান করুন।' });
    }
    const result = await jobService.reportJob({
      userId: req.user?.candidateId,
      jobId,
      jobTitle,
      jobUrl,
      issueType: finalIssueType,
      issueLabel: issueLabel || reason || finalIssueType,
      details: finalDetails,
      reporterName: reporterName || req.user?.name,
      reporterPhone: reporterPhone || req.user?.phone,
      reporterEmail: reporterEmail || req.user?.email,
    });
    return res.status(201).json({
      success: true,
      ...result,
      data: result,
    });
  }),
);

// GET /api/cv — Candidate CV profile payload
router.get(
  '/cv',
  checkAuth(),
  catchAsync(async (req: Request, res: Response) => {
    const safeCandidate = await candidateService.getProfile(req.user!.candidateId);
    return res.status(200).json({
      success: true,
      cv: safeCandidate,
      data: safeCandidate,
    });
  }),
);

// PUT/POST /api/cv — Save/Update Candidate CV & Profile data
const handleSaveCv = catchAsync(async (req: Request, res: Response) => {
  const updated = await candidateService.updateProfile(req.user!.candidateId, req.body || {});
  return res.status(200).json({
    success: true,
    message: 'সিভি তথ্য সফলভাবে সংরক্ষিত হয়েছে।',
    cv: updated,
    data: updated,
  });
});

router.put('/cv', checkAuth(), handleSaveCv);
router.post('/cv', checkAuth(), handleSaveCv);

// GET/POST /api/coupons/verify — Public/candidate coupon verification
const handleVerifyCoupon = catchAsync(async (req: Request, res: Response) => {
  const code = String(req.query.code || req.body?.code || '').trim().toUpperCase();
  const amount = Number(req.query.amount ?? req.body?.amount ?? 50);
  if (!code) {
    return res.status(400).json({ success: false, valid: false, error: 'কুপন কোড প্রদান করুন।' });
  }
  const coupon = await prisma.coupon.findUnique({ where: { code } });
  if (!coupon || coupon.status !== 'ACTIVE') {
    return res.status(404).json({ success: false, valid: false, error: 'অবৈধ বা নিষ্ক্রিয় কুপন কোড।' });
  }
  if (coupon.expiresAt && coupon.expiresAt < new Date()) {
    return res.status(400).json({ success: false, valid: false, error: 'কুপনটির মেয়াদ শেষ হয়ে গেছে।' });
  }
  if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) {
    return res.status(400).json({ success: false, valid: false, error: 'কুপনটির ব্যবহারের সীমা শেষ।' });
  }
  if (req.user?.candidateId) {
    const alreadyRedeemed = await prisma.couponRedemption.findFirst({
      where: { couponId: coupon.id, candidateId: req.user.candidateId },
    });
    if (alreadyRedeemed) {
      return res.status(409).json({
        success: false,
        valid: false,
        error: 'আপনি ইতিমধ্যে এই কুপনটি ব্যবহার করেছেন।',
      });
    }
  }
  const rawVal = Number(coupon.discountValue);
  let discount =
    coupon.discountType === 'PERCENTAGE' ? Math.round((amount * rawVal) / 100) : rawVal;
  if (coupon.maxDiscount && Number(coupon.maxDiscount) > 0) {
    discount = Math.min(discount, Number(coupon.maxDiscount));
  }
  discount = Math.max(0, Math.min(amount, discount));
  return res.status(200).json({
    success: true,
    valid: true,
    code: coupon.code,
    discount,
    finalAmount: Math.max(0, amount - discount),
    coupon,
  });
});

router.get('/coupons/verify', optionalAuth, handleVerifyCoupon);
router.post('/coupons/verify', optionalAuth, handleVerifyCoupon);

// GET /api/redirects — Public enabled 301/302 redirect rules for Next.js proxy
router.get(
  '/redirects',
  catchAsync(async (_req: Request, res: Response) => {
    const redirects = await prisma.redirectRule.findMany({
      where: { isEnabled: true },
      select: { id: true, fromPath: true, toPath: true, statusCode: true, isEnabled: true },
      orderBy: { createdAt: 'desc' },
    });
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    return res.status(200).json({
      success: true,
      redirects,
      data: redirects,
    });
  }),
);

export const utilityRoutes = router;
