import status from 'http-status';
import { prisma } from '../../lib/prisma';
import AppError from '../../errorHelpers/AppError';
import { JobStatus } from '../../../generated/prisma';

// Lightweight 60s in-memory cache for public aggregate stats to avoid repeated COUNT queries
let publicStatsCache: { expiresAt: number; data: any } | null = null;

const DEFAULT_HOME_HERO_ITEMS = [
  { title: 'নির্ভরযোগ্য তথ্য', desc: 'সঠিকতার পূর্ণ নিশ্চয়তা' },
  { title: 'দ্রুত আপডেট', desc: 'সর্বশেষ চাকরির খবর' },
  { title: 'বিশেষজ্ঞ গাইড', desc: 'ক্যারিয়ার পরামর্শ' },
  { title: 'সবার জন্য', desc: 'সমান সুযোগ' },
];

export function buildDefaultHomeSections() {
  return [
    {
      id: 'hero-main',
      type: 'hero',
      title: 'চাকরির খবর',
      subtitle: 'সরকারি ও বেসরকারি চাকরির সর্বশেষ বিজ্ঞপ্তি, আবেদন প্রক্রিয়া ও ক্যারিয়ার গাইড।',
      isVisible: true,
      content: {
        titleLine2Prefix: 'জানুন',
        titleHighlight: 'সবার আগে',
        ctaText: 'চাকরির বিজ্ঞপ্তি দেখুন',
        ctaUrl: '#circulars-section',
        secondaryCtaText: 'ভিডিও দেখুন',
        secondaryCtaUrl: 'https://www.youtube.com/watch?v=lu72YfaDU1o',
        videoUrl: 'https://www.youtube.com/watch?v=lu72YfaDU1o',
        imageUrl: '/images/hero-bg.jpg',
        items: DEFAULT_HOME_HERO_ITEMS,
      },
      style: {
        backgroundColor: '#021b14',
        textColor: '#ffffff',
        titleFontSize: '5xl',
        subtitleFontSize: 'lg',
        fontWeight: 'black',
        textAlign: 'left',
        paddingY: 'lg',
      },
    },
  ];
}

export const cmsService = {
  ensureDefaultHomePage: async () => {
    const existing = await prisma.pageRecord.findFirst({
      where: {
        OR: [{ id: 'home' }, { slug: 'home' }, { slug: '/home' }],
      },
    });
    if (existing) return existing;

    try {
      return await prisma.pageRecord.create({
        data: {
          id: 'home',
          slug: 'home',
          title: 'হোম পেজ (Home)',
          metaTitle: 'চাকরি সেবা • Chakri Sheba | বিডি চাকরির খবর ও আবেদন সার্ভিস',
          metaDescription: 'বাংলাদেশের সকল সরকারি, ব্যাংক ও বেসরকারি চাকরির সর্বশেষ বিজ্ঞপ্তি, আবেদন প্রক্রিয়া ও ক্যারিয়ার গাইড।',
          status: 'published',
          isSystemPage: true,
          sections: buildDefaultHomeSections(),
          publishedAt: new Date(),
        },
      });
    } catch {
      return await prisma.pageRecord.findFirst({
        where: { OR: [{ id: 'home' }, { slug: 'home' }, { slug: '/home' }] },
      });
    }
  },

  getPageBySlug: async (slug: string) => {
    const raw = String(slug || 'home').trim();
    const cleanNoSlash = raw.replace(/^\/+/, '') || 'home';
    const withSlash = `/${cleanNoSlash}`;

    if (cleanNoSlash === 'home') {
      await cmsService.ensureDefaultHomePage();
    }

    const page = await prisma.pageRecord.findFirst({
      where: {
        OR: [
          { slug: cleanNoSlash },
          { slug: withSlash },
          { id: raw },
          { id: cleanNoSlash },
        ],
      },
    });

    if (!page) {
      throw new AppError(status.NOT_FOUND, 'পেজটি খুঁজে পাওয়া যায়নি।');
    }

    return page;
  },

  getAllPages: async () => {
    await cmsService.ensureDefaultHomePage();
    return await prisma.pageRecord.findMany({
      orderBy: [{ isSystemPage: 'desc' }, { updatedAt: 'desc' }],
    });
  },

  getPlatformSettings: async () => {
    let settings = await prisma.platformSettings.findUnique({
      where: { id: 'global' },
    });

    if (!settings) {
      settings = await prisma.platformSettings.create({
        data: {
          id: 'global',
          siteName: 'চাকরি সেবা',
          tagline: 'বাংলাদেশের বিশ্বস্ত সরকারি ও ব্যাংক চাকরি আবেদন প্ল্যাটফর্ম',
          contactEmail: 'support@chakrisheba.com',
          supportPhone: '',
        },
      });
    }

    const rawGeneral = typeof settings.general === 'object' && settings.general !== null
      ? (settings.general as Record<string, any>)
      : {};
    const rawWorkflow = typeof settings.workflow === 'object' && settings.workflow !== null
      ? (settings.workflow as Record<string, any>)
      : {};
    const rawOperational = typeof settings.operational === 'object' && settings.operational !== null
      ? (settings.operational as Record<string, any>)
      : {};

    const cleanText = (val: any, fallback: string) => {
      const s = typeof val === 'string' ? val.trim() : '';
      if (!s || /\?{3,}/.test(s)) return fallback;
      return s
        .replace(/support@chakrisheba\.com/gi, 'support@moshiur.pro')
        .replace(/https?:\/\/(?:www\.)?chakrisheba\.com\/og-image\.jpe?g/gi, 'https://job-portal.moshiur.pro/og-image.png')
        .replace(/https?:\/\/(?:www\.)?chakrisheba\.com/gi, 'https://job-portal.moshiur.pro')
        .replace(/chakrisheba\.com/gi, 'job-portal.moshiur.pro')
        .replace(/চাকরিসেবা\s*\(ChakriSheba[^)]*\)/gi, 'চাকরি সেবা (job-portal.moshiur.pro)')
        .replace(/ChakriSheba\.com/gi, 'job-portal.moshiur.pro');
    };

    const sanitizeRecursive = (input: any): any => {
      if (typeof input === 'string') return cleanText(input, '');
      if (Array.isArray(input)) return input.map(sanitizeRecursive);
      if (input && typeof input === 'object' && !(input instanceof Date)) {
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(input)) {
          out[k] = sanitizeRecursive(v);
        }
        return out;
      }
      return input;
    };

    const cleanPlaceholderPhone = (val?: string | null) => {
      const s = String(val || '').trim();
      if (!s || s === '+8801700000000' || s === '01700-000000' || s === '01700000000') return '';
      return s;
    };

    const general: Record<string, any> = {
      ...sanitizeRecursive(rawGeneral),
      siteName: cleanText(rawGeneral.siteName || settings.siteName, 'চাকরি সেবা'),
      tagline: cleanText(rawGeneral.tagline || settings.tagline, 'বাংলাদেশের বিশ্বস্ত সরকারি ও ব্যাংক চাকরি আবেদন প্ল্যাটফর্ম'),
      contactEmail: cleanText(rawGeneral.contactEmail || settings.contactEmail || 'support@moshiur.pro', 'support@moshiur.pro'),
      supportEmail: cleanText(rawGeneral.supportEmail || rawGeneral.contactEmail || settings.contactEmail || 'support@moshiur.pro', 'support@moshiur.pro'),
      supportPhone: cleanPlaceholderPhone(rawGeneral.supportPhone || settings.supportPhone),
      whatsappNumber: cleanPlaceholderPhone(rawGeneral.whatsappNumber),
      heroHeadline: cleanText(rawGeneral.heroHeadline, 'সঠিক তথ্যে নির্ভুল সরকারি ও ব্যাংক চাকরি আবেদন'),
      footerCopyright: cleanText(
        rawGeneral.footerCopyright || rawGeneral.copyrightText,
        `© ${new Date().getFullYear()} চাকরি সেবা (job-portal.moshiur.pro) • সর্বস্বত্ব সংরক্ষিত।`
      ),
      supportPhoneNormalized: cleanPlaceholderPhone(rawGeneral.supportPhone || settings.supportPhone),
    };
    if (general.copyrightText) {
      general.copyrightText = cleanText(general.copyrightText, general.footerCopyright);
    }
    if (typeof general.facebookUrl === 'string' && /chakrisheba/i.test(general.facebookUrl)) general.facebookUrl = '';
    if (typeof general.telegramUrl === 'string' && /chakrisheba/i.test(general.telegramUrl)) general.telegramUrl = '';
    if (typeof general.youtubeUrl === 'string' && /chakrisheba/i.test(general.youtubeUrl)) general.youtubeUrl = '';

    const workflow = {
      defaultServiceFee: 50,
      autoVerifyEmails: false,
      allowWalletSplit: true,
      enableAiResumeImport: true,
      ...rawWorkflow,
    };

    const operational = {
      maintenanceMode: false,
      allowRegistration: true,
      bkashNumber: '',
      nagadNumber: '',
      ...rawOperational,
    };
    operational.bkashNumber = cleanPlaceholderPhone(operational.bkashNumber);
    operational.nagadNumber = cleanPlaceholderPhone(operational.nagadNumber);

    const rawSeo = sanitizeRecursive((settings.seoDefaults as Record<string, any>) || {});
    const seo = {
      ...rawSeo,
      ...(rawSeo.defaultTitle ? { defaultTitle: cleanText(rawSeo.defaultTitle, 'চাকরি সেবা • Chakri Sheba | বিডি চাকরির খবর ও আবেদন সার্ভিস') } : {}),
      ...(rawSeo.defaultDescription ? { defaultDescription: cleanText(rawSeo.defaultDescription, 'বাংলাদেশের সকল সরকারি ও বেসরকারি চাকরির নিয়মিত আপডেট এবং ঘরে বসেই নির্ভুল আবেদনের বিশ্বস্ত প্ল্যাটফর্ম।') } : {}),
      defaultOgImage:
        rawSeo.defaultOgImage && !/chakrisheba\.com/i.test(rawSeo.defaultOgImage)
          ? cleanText(rawSeo.defaultOgImage, 'https://job-portal.moshiur.pro/og-image.png')
          : 'https://job-portal.moshiur.pro/og-image.png',
    };

    return {
      ...settings,
      siteName: general.siteName,
      tagline: general.tagline,
      contactEmail: general.contactEmail,
      supportPhone: general.supportPhone,
      seoDefaults: seo,
      general,
      workflow,
      operational,
      headerLinks: Array.isArray(settings.headerMenu) ? settings.headerMenu : [],
      footerLinks: settings.footerMenu || { columns: [] },
      seo,
    };
  },

  getPublicStats: async () => {
    const now = Date.now();
    if (publicStatsCache && publicStatsCache.expiresAt > now) {
      return publicStatsCache.data;
    }

    const [
      publishedJobs,
      totalCandidates,
      totalApplications,
      completedApplications,
      totalSubscribers,
      totalOrganizations,
    ] = await Promise.all([
      prisma.jobCircular.count({ where: { status: JobStatus.PUBLISHED } }),
      prisma.candidate.count(),
      prisma.applicationRequest.count(),
      prisma.applicationRequest.count({ where: { status: 'COMPLETED' } }),
      prisma.jobAlertSubscription.count(),
      prisma.organization.count({ where: { isActive: true } }),
    ]);

    const data = {
      publishedJobs,
      totalCandidates,
      totalApplications,
      completedApplications,
      totalSubscribers,
      totalOrganizations,
      updatedAt: new Date().toISOString(),
    };

    publicStatsCache = { expiresAt: now + 60_000, data };
    return data;
  },

  getPublicReviews: async () => {
    return await prisma.candidateReview.findMany({
      where: { isApproved: true },
      orderBy: [{ orderIndex: 'asc' }, { createdAt: 'desc' }],
    });
  },

  getContentPosts: async (kind?: string) => {
    return await prisma.blogPost.findMany({
      where: {
        status: 'published',
        ...(kind ? { kind } : {}),
      },
      orderBy: { publishedAt: 'desc' },
    });
  },

  getContentPostBySlug: async (slug: string) => {
    const post = await prisma.blogPost.findUnique({ where: { slug } });
    if (!post || post.status !== 'published') {
      throw new AppError(status.NOT_FOUND, 'কনটেন্টটি খুঁজে পাওয়া যায়নি।');
    }
    return post;
  },

  getMediaItems: async () => {
    return await prisma.mediaItem.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  },
};
