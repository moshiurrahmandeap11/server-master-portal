import status from 'http-status';
import { prisma } from '../../lib/prisma';
import AppError from '../../errorHelpers/AppError';
import { cmsService } from '../cms/cms.service';

export type AuditRecorder = (
  action: string,
  entity: string,
  entityId?: string,
  details?: any,
  adminEmail?: string
) => Promise<void>;

export const createAdminCmsService = (recordAdminAudit: AuditRecorder) => ({
  // Coupons CRUD
  getAllCoupons: async () => {
    return await prisma.coupon.findMany({
      orderBy: { createdAt: 'desc' },
    });
  },

  createCoupon: async (data: any) => {
    const rawType = String(data.discountType || 'FIXED').toUpperCase();
    const discountType = rawType === 'PERCENTAGE' || rawType === 'PERCENT' ? 'PERCENTAGE' : 'FIXED';
    const minSpendVal = data.minSpend ?? data.minServiceCharge;
    const maxDiscountVal = data.maxDiscount ?? data.maxDiscountCap;
    const usageLimitVal = data.usageLimit ?? data.globalUsageLimit;
    const expiresVal = data.expiresAt ?? data.expiryDate;
    const stackableVal = data.stackable ?? data.allowCombineWithRaffle;
    const rawStatus = String(data.status || 'ACTIVE').toUpperCase();
    const statusVal =
      rawStatus === 'EXPIRED'
        ? 'EXPIRED'
        : rawStatus === 'INACTIVE' || rawStatus === 'PAUSED' || rawStatus === 'DISABLED'
          ? 'DISABLED'
          : 'ACTIVE';

    let parsedExpiresAt: Date | null = null;
    if (expiresVal) {
      const d = new Date(expiresVal);
      if (isNaN(d.getTime())) throw new AppError(status.BAD_REQUEST, 'মেয়াদকালের তারিখ সঠিক নয়।');
      parsedExpiresAt = d;
    }

    return await prisma.coupon.create({
      data: {
        code: String(data.code || '').trim().toUpperCase(),
        discountType,
        discountValue: Number(data.discountValue ?? data.value ?? 0),
        minSpend: minSpendVal !== undefined && minSpendVal !== '' && minSpendVal !== null ? Number(minSpendVal) : null,
        maxDiscount: maxDiscountVal !== undefined && maxDiscountVal !== '' && maxDiscountVal !== null ? Number(maxDiscountVal) : null,
        usageLimit: usageLimitVal !== undefined && usageLimitVal !== '' && usageLimitVal !== null ? Number(usageLimitVal) : null,
        description: data.description || data.title || null,
        stackable: stackableVal !== undefined ? Boolean(stackableVal) : true,
        status: statusVal as any,
        expiresAt: parsedExpiresAt,
      },
    });
  },

  deleteCoupon: async (id: string) => {
    await prisma.coupon.delete({ where: { id } });
    return { success: true };
  },

  // Raffles CRUD
  getAllRaffles: async () => {
    return await prisma.raffleCampaign.findMany({
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { entries: true } } },
    });
  },

  createRaffle: async (data: any) => {
    const endsVal = data.endsAt ?? data.endDate;
    let parsedEndsAt: Date | null = null;
    if (endsVal) {
      const d = new Date(endsVal);
      if (isNaN(d.getTime())) throw new AppError(status.BAD_REQUEST, 'শেষ তারিখ সঠিক নয়।');
      parsedEndsAt = d;
    }
    return await prisma.raffleCampaign.create({
      data: {
        title: String(data.title || 'নতুন র‍্যাফেল ক্যাম্পেইন').trim(),
        description: data.description || null,
        prizeDescription: data.prizeDescription || null,
        rewardAmount: Number(data.rewardAmount ?? data.prizeAmount ?? data.amount ?? data.bonusValue ?? 0),
        status: String(data.status || 'active').toLowerCase(),
        endsAt: parsedEndsAt,
      },
    });
  },

  // Pages & CMS
  getAllPages: async () => {
    await cmsService.ensureDefaultHomePage();
    return await prisma.pageRecord.findMany({
      orderBy: [{ isSystemPage: 'desc' }, { updatedAt: 'desc' }],
    });
  },

  createPage: async (data: any) => {
    const rawId = String(data.id || data.slug || `page-${Date.now().toString(36)}`).replace(/^\/+/, '');
    const cleanSlug = String(data.slug || rawId).replace(/^\/+/, '');
    return await prisma.pageRecord.create({
      data: {
        id: rawId,
        slug: cleanSlug,
        title: data.title,
        metaTitle: data.metaTitle || null,
        metaDescription: data.metaDescription || null,
        sections: data.sections || [],
        status: data.status || 'published',
      },
    });
  },

  updatePage: async (id: string, data: any) => {
    const clean = String(id || '').replace(/^\/+/, '');
    const existing = await prisma.pageRecord.findFirst({
      where: { OR: [{ id }, { id: clean }, { slug: clean }, { slug: `/${clean}` }] },
    });
    if (!existing) throw new AppError(status.NOT_FOUND, 'পৃষ্ঠা খুঁজে পাওয়া যায়নি।');
    const allowed: any = {};
    for (const k of ['slug', 'title', 'metaTitle', 'metaDescription', 'status', 'sections', 'revisions', 'publishedAt', 'version']) {
      if (data[k] !== undefined) {
        allowed[k] = k === 'slug' ? String(data[k]).replace(/^\/+/, '') : data[k];
      }
    }
    if (data.action === 'publish') {
      allowed.status = 'published';
      allowed.publishedAt = new Date();
    }
    return await prisma.pageRecord.update({
      where: { id: existing.id },
      data: allowed,
    });
  },

  deletePage: async (id: string) => {
    const clean = String(id || '').replace(/^\/+/, '');
    const existing = await prisma.pageRecord.findFirst({
      where: { OR: [{ id }, { id: clean }, { slug: clean }, { slug: `/${clean}` }] },
    });
    if (!existing) throw new AppError(status.NOT_FOUND, 'পৃষ্ঠা খুঁজে পাওয়া যায়নি।');
    await prisma.pageRecord.delete({ where: { id: existing.id } });
    return { success: true };
  },

  // Media
  getAllMedia: async () => {
    return await prisma.mediaItem.findMany({
      orderBy: { createdAt: 'desc' },
    });
  },

  deleteMedia: async (id: string) => {
    await prisma.mediaItem.delete({ where: { id } });
    return { success: true };
  },

  // Platform Settings (single source of truth via cmsService)
  getPlatformSettings: async () => {
    return await cmsService.getPlatformSettings();
  },

  updatePlatformSettings: async (data: any) => {
    const existing = await prisma.platformSettings.findUnique({ where: { id: 'global' } });
    const incomingGeneral = data.general && typeof data.general === 'object' ? data.general : {};
    const incomingWorkflow = data.workflow && typeof data.workflow === 'object' ? data.workflow : {};
    const incomingOperational = data.operational && typeof data.operational === 'object' ? data.operational : {};

    const mergedGeneral = {
      ...(typeof existing?.general === 'object' && existing.general !== null ? (existing.general as any) : {}),
      ...incomingGeneral,
    };
    const mergedWorkflow = {
      ...(typeof existing?.workflow === 'object' && existing.workflow !== null ? (existing.workflow as any) : {}),
      ...incomingWorkflow,
    };
    const mergedOperational = {
      ...(typeof existing?.operational === 'object' && existing.operational !== null ? (existing.operational as any) : {}),
      ...incomingOperational,
    };

    const allowed: any = {
      siteName: data.siteName ?? incomingGeneral.siteName ?? existing?.siteName ?? 'চাকরি সেবা',
      tagline: data.tagline ?? incomingGeneral.tagline ?? existing?.tagline,
      contactEmail: data.contactEmail ?? incomingGeneral.contactEmail ?? existing?.contactEmail,
      supportPhone: data.supportPhone ?? incomingGeneral.supportPhone ?? existing?.supportPhone,
      headerMenu: data.headerMenu ?? data.headerLinks ?? existing?.headerMenu,
      footerMenu: data.footerMenu ?? data.footerLinks ?? existing?.footerMenu,
      seoDefaults: data.seoDefaults ?? data.seo ?? existing?.seoDefaults,
      general: mergedGeneral,
      workflow: mergedWorkflow,
      operational: mergedOperational,
    };

    const saved = await prisma.platformSettings.upsert({
      where: { id: 'global' },
      update: allowed,
      create: { id: 'global', ...allowed },
    });
    const seoSrc = allowed.seoDefaults as Record<string, any> | undefined;
    if (seoSrc && (seoSrc.defaultTitle || seoSrc.defaultDescription)) {
      await prisma.pageRecord
        .updateMany({
          where: { OR: [{ id: 'home' }, { slug: 'home' }] },
          data: {
            ...(seoSrc.defaultTitle ? { metaTitle: String(seoSrc.defaultTitle) } : {}),
            ...(seoSrc.defaultDescription ? { metaDescription: String(seoSrc.defaultDescription) } : {}),
          },
        })
        .catch(() => {});
    }
    await recordAdminAudit('UPDATE_SETTINGS', 'PlatformSettings', 'global');
    return await cmsService.getPlatformSettings().catch(() => saved);
  },

  // Job Reports
  getAllJobReports: async () => {
    return await prisma.jobReport.findMany({
      orderBy: { createdAt: 'desc' },
    });
  },

  updateJobReportStatus: async (id: string, statusVal: string) => {
    return await prisma.jobReport.update({
      where: { id },
      data: { status: statusVal },
    });
  },
});
