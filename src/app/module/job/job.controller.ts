import { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import net from 'net';
import dns from 'dns/promises';
import status from 'http-status';
import { env } from '../../config/env';
import { catchAsync } from '../../shared/catchAsync';
import { sendResponse } from '../../shared/sendResponse';
import { jobService } from './job.service';
import { getR2ObjectBuffer } from '../../utils/r2Storage';

const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const MEDIA_FETCH_TIMEOUT_MS = 15000;

function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().replace(/^::ffff:/, '');
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true;
    if (ip.startsWith('ff')) return true;
    return false;
  }
  return true;
}

async function validateExternalMediaUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Unsupported protocol');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credentials in URL not allowed');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Internal hostname blocked');
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) throw new Error('Private IP blocked');
    return parsed;
  }
  const records = await dns.lookup(host, { all: true });
  if (!records || records.length === 0) {
    throw new Error('DNS resolution failed');
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error('Resolved private IP blocked');
    }
  }
  return parsed;
}

export const jobController = {
  getAllJobs: catchAsync(async (req: Request, res: Response) => {
    const result = await jobService.getAllJobs(req.query);

    return res.status(status.OK).json({
      success: true,
      message: 'চাকরির তালিকা লোড সফল হয়েছে।',
      jobs: result.jobs,
      data: result.jobs,
      total: result.total,
      totalPages: result.meta?.totalPages || 1,
      statusCounts: result.statusCounts,
      meta: result.meta,
    });
  }),

  searchJobs: catchAsync(async (req: Request, res: Response) => {
    const result = await jobService.searchJobs(req.query);

    return res.status(200).json({
      success: true,
      message: 'চাকরি অনুসন্ধান সম্পন্ন।',
      jobs: result.jobs,
      total: result.total,
      queryNormalized: result.queryNormalized,
      data: result.jobs,
      meta: result.meta,
    });
  }),

  getDailyJobs: catchAsync(async (req: Request, res: Response) => {
    const dateStr = (req.params.date || req.query.date) as string | undefined;
    const result = await jobService.getDailyJobs(dateStr);

    return res.status(200).json({
      success: true,
      date: result.date,
      jobs: result.jobs,
      data: result.jobs,
    });
  }),

  getClosingSoonJobs: catchAsync(async (req: Request, res: Response) => {
    const limit = Number(req.query.limit) || 20;
    const result = await jobService.getFeedJobs('closing-soon', limit);

    return res.status(200).json({
      success: true,
      feedType: 'closing-soon',
      jobs: result.jobs,
      data: result.jobs,
    });
  }),

  getDeadlineTodayJobs: catchAsync(async (req: Request, res: Response) => {
    const limit = Number(req.query.limit) || 20;
    const result = await jobService.getFeedJobs('deadline-today', limit);

    return res.status(200).json({
      success: true,
      feedType: 'deadline-today',
      jobs: result.jobs,
      data: result.jobs,
    });
  }),

  getTodaysJobs: catchAsync(async (req: Request, res: Response) => {
    const limit = Number(req.query.limit) || 20;
    const result = await jobService.getFeedJobs('todays-jobs', limit);

    return res.status(200).json({
      success: true,
      feedType: 'todays-jobs',
      jobs: result.jobs,
      data: result.jobs,
    });
  }),

  getFeaturedJobs: catchAsync(async (req: Request, res: Response) => {
    const limit = Number(req.query.limit) || 20;
    const result = await jobService.getFeedJobs('featured-jobs', limit);

    return res.status(200).json({
      success: true,
      feedType: 'featured-jobs',
      jobs: result.jobs,
      data: result.jobs,
    });
  }),

  getLatestJobs: catchAsync(async (req: Request, res: Response) => {
    const limit = Number(req.query.limit) || 20;
    const result = await jobService.getFeedJobs('latest-jobs', limit);

    return res.status(200).json({
      success: true,
      feedType: 'latest-jobs',
      jobs: result.jobs,
      data: result.jobs,
    });
  }),

  getUpdatedCirculars: catchAsync(async (req: Request, res: Response) => {
    const limit = Number(req.query.limit) || 20;
    const result = await jobService.getFeedJobs('updated-circulars', limit);

    return res.status(200).json({
      success: true,
      feedType: 'updated-circulars',
      jobs: result.jobs,
      data: result.jobs,
    });
  }),

  getDeadlineStatus: catchAsync(async (req: Request, res: Response) => {
    const result = await jobService.getDeadlineStatus(req.params.id);

    return res.status(200).json({
      success: true,
      data: result,
      ...result,
    });
  }),

  downloadJobPdf: catchAsync(async (req: Request, res: Response) => {
    const result = await jobService.getJobDownloadInfo(req.params.id);
    if (result.redirectUrl) {
      return res.redirect(result.redirectUrl);
    }
    return res.status(200).json({
      success: true,
      ...result,
    });
  }),

  reportJob: catchAsync(async (req: Request, res: Response) => {
    if (req.method === 'GET') {
      const id = (req.query.id || req.params.id) as string;
      const result = await jobService.getJobReport(id);
      return res.status(200).json({
        success: true,
        report: result.report,
      });
    }

    const result = await jobService.reportJob({
      ...req.body,
      userId: req.user?.candidateId,
      reporterEmail: req.body?.reporterEmail || req.user?.email,
      reporterPhone: req.body?.reporterPhone || req.user?.phone,
      reporterName: req.body?.reporterName || req.user?.name,
    });
    return res.status(200).json({
      success: true,
      trackingCode: result.trackingCode,
      message: result.message,
      report: result.report,
    });
  }),

  subscribeJobAlerts: catchAsync(async (req: Request, res: Response) => {
    if (req.method === 'GET') {
      const result = await jobService.getJobAlertStats();
      return res.status(200).json({
        success: true,
        stats: result.stats,
      });
    }

    const result = await jobService.subscribeJobAlerts(req.body);
    return res.status(200).json({
      success: true,
      message: result.message,
      subscription: result.subscription,
    });
  }),

  checkEligibility: catchAsync(async (req: Request, res: Response) => {
    const candidateId = req.user?.candidateId || null;
    const jobId = (req.body?.jobId || req.query?.jobId) as string;
    const positionId = (req.body?.positionId || req.query?.positionId) as string | undefined;
    if (!jobId) {
      return res.status(400).json({ success: false, message: 'চাকরির আইডি (jobId) প্রদান করুন।' });
    }
    const result = await jobService.checkEligibility(candidateId, jobId, positionId);

    return res.status(200).json({
      success: true,
      ...result,
      data: result,
    });
  }),

  getCategories: catchAsync(async (_req: Request, res: Response) => {
    const result = await jobService.getCategories();

    sendResponse(res, {
      httpStatusCode: status.OK,
      success: true,
      message: 'ক্যাটাগরি তালিকা লোড সফল হয়েছে।',
      data: result,
    });
  }),

  getOrganizations: catchAsync(async (_req: Request, res: Response) => {
    const result = await jobService.getOrganizations();

    return res.status(200).json({
      success: true,
      message: 'প্রতিষ্ঠানসমূহের তালিকা লোড সফল হয়েছে।',
      organizations: result,
      data: result,
    });
  }),

  getOrganizationBySlug: catchAsync(async (req: Request, res: Response) => {
    const result = await jobService.getOrganizationBySlug(req.params.slug);

    return res.status(200).json({
      success: true,
      message: 'প্রতিষ্ঠানের বিবরণ ও সার্কুলার।',
      ...result,
      data: result,
    });
  }),

  getJobDetails: catchAsync(async (req: Request, res: Response) => {
    const result = await jobService.getJobByIdOrSlug(req.params.idOrSlug);

    return res.status(200).json({
      success: true,
      message: 'চাকরির বিবরণ সফলভাবে পাওয়া গেছে।',
      job: result,
      data: result,
    });
  }),

  streamMediaBinary: catchAsync(async (req: Request, res: Response) => {
    const b64 = String(req.query.b || '').trim();
    const rawUrlParam = String(req.query.url || '').trim();
    if (!b64 && !rawUrlParam) {
      return res.status(400).json({ success: false, message: 'মিডিয়া প্যারামিটার পাওয়া যায়নি।' });
    }
    let target = '';
    if (b64) {
      try {
        target = Buffer.from(b64, 'base64').toString('utf8').trim();
      } catch {
        return res.status(400).json({ success: false, message: 'অবৈধ মিডিয়া প্যারামিটার।' });
      }
    } else {
      target = rawUrlParam;
    }

    const detectMediaHeaders = (buf: Buffer, urlHint: string, upstreamCt?: string | null) => {
      const isPdfMagic = buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF';
      const isPdfUrl = /\.pdf(?:[?#]|$)/i.test(urlHint) || (upstreamCt || '').toLowerCase().includes('application/pdf');
      if (isPdfMagic || isPdfUrl) {
        return { contentType: 'application/pdf', disposition: 'inline' };
      }
      if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { contentType: 'image/png', disposition: 'inline' };
      }
      if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        return { contentType: 'image/jpeg', disposition: 'inline' };
      }
      if (upstreamCt && /^(?:image|application\/pdf)/i.test(upstreamCt)) {
        return { contentType: upstreamCt.split(';')[0].trim(), disposition: 'inline' };
      }
      return { contentType: 'application/octet-stream', disposition: 'inline' };
    };

    // Serve local public job media (/uploads/media/ or /uploads/circulars/) safely without .pdf Content-Type
    const cleanTargetPath = target.split('?')[0].split('#')[0];
    const matchedSubdir = cleanTargetPath.includes('/uploads/media/')
      ? 'media'
      : cleanTargetPath.includes('/uploads/circulars/')
      ? 'circulars'
      : null;

    if (matchedSubdir) {
      const filename = path.basename(cleanTargetPath);
      if (!filename || filename === '.' || filename === '..') {
        return res.status(400).json({ success: false, message: 'অবৈধ মিডিয়া ফাইল নাম।' });
      }
      const allowedDir = path.resolve(env.CHAKRI_UPLOAD_DIR, matchedSubdir);
      const resolvedPath = path.resolve(allowedDir, filename);
      if (!resolvedPath.startsWith(allowedDir + path.sep)) {
        return res.status(403).json({ success: false, message: 'অননুমোদিত মিডিয়া পাথ।' });
      }
      const stat = await fs.promises.stat(resolvedPath).catch(() => null);
      if (stat && stat.isFile()) {
        if (stat.size > MAX_MEDIA_BYTES) {
          return res.status(413).json({ success: false, message: 'ফাইলের আকার নির্ধারিত সীমার চেয়ে বড়।' });
        }
        const buffer = await fs.promises.readFile(resolvedPath);
        const { contentType, disposition } = detectMediaHeaders(buffer, filename);
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', disposition);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        return res.status(200).send(buffer);
      }

      const r2Buf = await getR2ObjectBuffer(`${matchedSubdir}/${filename}`);
      if (!r2Buf) {
        return res.status(404).json({ success: false, message: 'ফাইল পাওয়া যায়নি।' });
      }
      if (r2Buf.length > MAX_MEDIA_BYTES) {
        return res.status(413).json({ success: false, message: 'ফাইলের আকার নির্ধারিত সীমার চেয়ে বড়।' });
      }
      const { contentType, disposition } = detectMediaHeaders(r2Buf, filename);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', disposition);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.status(200).send(r2Buf);
    }

    if (/^https?:\/\//i.test(target)) {
      let currentUrl = target;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), MEDIA_FETCH_TIMEOUT_MS);
      try {
        let upstream: globalThis.Response | null = null;
        for (let hop = 0; hop < 5; hop++) {
          const safeUrl = await validateExternalMediaUrl(currentUrl);
          upstream = await fetch(safeUrl.toString(), {
            redirect: 'manual',
            signal: controller.signal,
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
              'Accept': 'application/pdf,image/webp,image/apng,image/*,*/*;q=0.8',
              'Referer': `${safeUrl.origin}/`,
            },
          });
          if (upstream.status >= 300 && upstream.status < 400) {
            const loc = upstream.headers.get('location');
            if (!loc) break;
            currentUrl = new URL(loc, safeUrl).toString();
            continue;
          }
          break;
        }

        if (!upstream || !upstream.ok) {
          return res.status(404).json({ success: false, message: 'বাহ্যিক ফাইল লোড করা যায়নি।' });
        }

        const contentLength = Number(upstream.headers.get('content-length') || 0);
        if (contentLength > MAX_MEDIA_BYTES) {
          return res.status(413).json({ success: false, message: 'ফাইলের আকার নির্ধারিত সীমার চেয়ে বড়।' });
        }

        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        const reader = upstream.body?.getReader();
        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              totalBytes += value.byteLength;
              if (totalBytes > MAX_MEDIA_BYTES) {
                await reader.cancel().catch(() => {});
                controller.abort();
                return res.status(413).json({ success: false, message: 'ফাইলের আকার নির্ধারিত সীমার চেয়ে বড়।' });
              }
              chunks.push(value);
            }
          }
        }
        const finalBuf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
        if (finalBuf.length === 0) {
          return res.status(502).json({ success: false, message: 'ফাইলের কন্টেন্ট খালি পাওয়া গেছে।' });
        }
        const { contentType, disposition } = detectMediaHeaders(
          finalBuf,
          currentUrl,
          upstream.headers.get('content-type'),
        );
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', disposition);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        return res.status(200).send(finalBuf);
      } catch (err: any) {
        if (err?.name === 'AbortError') {
          return res.status(504).json({ success: false, message: 'বাহ্যিক ফাইল লোড করতে সময় শেষ হয়েছে।' });
        }
        return res.status(403).json({ success: false, message: 'অননুমোদিত বা অকার্যকর মিডিয়া ইউআরএল।' });
      } finally {
        clearTimeout(timeout);
      }
    }

    return res.status(400).json({ success: false, message: 'অসমর্থিত মিডিয়া পাথ।' });
  }),
};
