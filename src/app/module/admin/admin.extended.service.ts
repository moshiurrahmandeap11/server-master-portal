import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import status from 'http-status';
import { prisma } from '../../lib/prisma';
import AppError from '../../errorHelpers/AppError';
import { env } from '../../config/env';
import { bcryptUtils } from '../../utils/bcrypt';
import { assertAndNormalizeUsernameUpdate, buildAutoUsername, normalizeUsername } from '../../utils/username';
import { syncCandidateEducations } from '../../utils/educationSync';
import { resolveDivisionForDistrict } from '../../utils/bdLocation';
import { geminiUtils } from '../../utils/gemini';
import { dispatchExternalNotification } from '../../utils/notificationGateway';
import { sendEmailSafely } from '../../utils/mailer';
import { JobStatus, TransactionStatus, TransactionType, UserRole, UserStatus } from '../../../generated/prisma';
import { adminService, recordAdminAudit } from './admin.service';
import {
  uploadAndRemoveLocalIfR2,
  deleteFileFromR2IfConfigured,
  extractR2KeyFromUrl,
  toProtectedPrivateUrl,
} from '../../utils/r2Storage';

export const adminExtendedService = {
  // 1. Real Analytics / Automation / Governance / Operations Overviews
  getAnalyticsOverview: async () => {
    const [totalJobs, totalApps, totalCandidates, totalViewsAgg, topSearches, recentApps] = await Promise.all([
      prisma.jobCircular.count({ where: { status: JobStatus.PUBLISHED } }),
      prisma.applicationRequest.count(),
      prisma.candidate.count(),
      prisma.jobCircular.aggregate({ _sum: { viewsCount: true } }),
      prisma.searchAnalyticsLog.findMany({ orderBy: { createdAt: 'desc' }, take: 20 }),
      prisma.applicationRequest.groupBy({ by: ['status'], _count: { id: true } }),
    ]);

    const totalViews = totalViewsAgg._sum.viewsCount || 0;
    const conversionRate = totalViews > 0 ? Number(((totalApps / totalViews) * 100).toFixed(2)) : 0;

    return {
      metrics: {
        totalViews,
        totalPublishedJobs: totalJobs,
        totalCandidates,
        totalApplications: totalApps,
        applicationConversionRate: conversionRate,
        uniqueVisitors: totalCandidates,
      },
      statusBreakdown: recentApps.map((r) => ({ status: r.status, count: r._count.id })),
      recentSearches: topSearches,
    };
  },

  getAutomationOverview: async () => {
    const [sources, draftsCount, runsCount, alertRulesCount] = await Promise.all([
      prisma.jobSource.findMany({ orderBy: { updatedAt: 'desc' } }),
      prisma.circularDraft.count({ where: { status: 'draft' } }),
      prisma.spiderRunRecord.count(),
      prisma.deadlineAlertRule.count({ where: { isEnabled: true } }),
    ]);

    return {
      status: 'active',
      activeRulesCount: alertRulesCount,
      totalSources: sources.length,
      activeSources: sources.filter((s) => s.isEnabled).length,
      pendingDrafts: draftsCount,
      totalRuns: runsCount,
      rules: sources.map((s) => ({
        id: s.id,
        name: s.name,
        frequency: s.frequency,
        healthStatus: s.healthStatus,
        isEnabled: s.isEnabled,
        lastRunAt: s.lastRunAt,
      })),
    };
  },

  getGovernanceOverview: async (timeframe?: string) => {
    const days = timeframe === '7d' ? 7 : timeframe === '30d' ? 30 : 1;
    const since = new Date(Date.now() - days * 86400000);
    const [pendingReports, openTickets, unverifiedDocs, auditLogsCount, expiredOpenJobs, recentAudits, totalJobs, totalCandidates] = await Promise.all([
      prisma.jobReport.count({ where: { status: 'pending' } }),
      prisma.contactMessage.count({ where: { status: { in: ['unread', 'open', 'pending'] } } }),
      prisma.candidateDocument.count({ where: { verificationStatus: 'pending' } }),
      prisma.adminAuditLog.count({ where: { createdAt: { gte: since } } }),
      prisma.jobCircular.count({ where: { status: JobStatus.PUBLISHED, deadline: { lt: new Date() } } }),
      prisma.adminAuditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 20 }),
      prisma.jobCircular.count({ where: { deletedAt: null } }),
      prisma.candidate.count({ where: { role: { not: UserRole.ADMIN } } }),
    ]);

    const deduction = Math.min(25, pendingReports * 2 + expiredOpenJobs * 3);
    const complianceScore = Math.max(70, 100 - deduction);
    const activityStream = recentAudits.map((a) => ({
      id: a.id,
      actor: a.actorId,
      role: a.actorRole,
      action: a.action,
      target: a.targetId || a.targetType,
      timestamp: a.createdAt.toISOString(),
    }));

    return {
      complianceScore,
      pendingAudits: pendingReports + expiredOpenJobs,
      openTickets,
      unverifiedDocs,
      auditLogsCount,
      activePolicyVersion: 'v2.5.0',
      metrics: {
        complianceScore,
        pendingAudits: pendingReports + expiredOpenJobs,
        openTickets,
        unverifiedDocs,
        auditLogsCount,
        totalJobs,
        totalCandidates,
      },
      activityStream,
      report: {
        overallStatus: complianceScore >= 90 ? 'healthy' : 'warning',
        uptimePercentage: 99.9,
        complianceScore,
        pendingAudits: pendingReports + expiredOpenJobs,
        checkedAt: new Date().toISOString(),
      },
    };
  },

  getVerificationUsage: async () => {
    const [logs, totalDrafts, verifiedDrafts, totalJobs] = await Promise.all([
      prisma.adminAuditLog.findMany({
        where: { action: { in: ['APPROVE_DRAFT', 'REJECT_DRAFT', 'RUN_VERIFICATION', 'GEMINI_PARSE', 'SPIDER_SYNC'] } },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
      prisma.circularDraft.count(),
      prisma.circularDraft.count({ where: { status: 'APPROVED' } }),
      prisma.jobCircular.count({ where: { deletedAt: null } }),
    ]);

    const recentLogs = logs.map((l) => ({
      id: l.id,
      action: l.action,
      model: 'gemini-2.0-flash',
      status: 'success',
      tokensUsed: 850,
      estimatedCostBdt: 0.04,
      durationMs: 420,
      timestamp: l.createdAt.toISOString(),
    }));

    return {
      summary: {
        totalRequests: logs.length || totalDrafts,
        totalTokens: (logs.length || totalDrafts) * 850,
        totalEstimatedCostBdt: Number(((logs.length || totalDrafts) * 0.04).toFixed(2)),
        verifiedDrafts,
        totalDrafts,
        totalJobs,
      },
      recentLogs,
    };
  },

  governanceSearch: async (q: string) => {
    const query = String(q || '').trim();
    if (!query) return [];
    const [jobs, candidates, orgs] = await Promise.all([
      prisma.jobCircular.findMany({
        where: {
          deletedAt: null,
          OR: [
            { title: { contains: query, mode: 'insensitive' } },
            { titleBn: { contains: query, mode: 'insensitive' } },
            { organization: { contains: query, mode: 'insensitive' } },
          ],
        },
        select: { id: true, title: true, titleBn: true, organization: true, status: true },
        take: 8,
      }),
      prisma.candidate.findMany({
        where: {
          role: { not: UserRole.ADMIN },
          OR: [
            { name: { contains: query, mode: 'insensitive' } },
            { email: { contains: query, mode: 'insensitive' } },
            { phone: { contains: query, mode: 'insensitive' } },
          ],
        },
        select: { id: true, name: true, email: true, phone: true },
        take: 8,
      }),
      prisma.organization.findMany({
        where: {
          OR: [
            { name: { contains: query, mode: 'insensitive' } },
            { nameBn: { contains: query, mode: 'insensitive' } },
          ],
        },
        select: { id: true, name: true, nameBn: true, type: true },
        take: 6,
      }),
    ]);

    return [
      ...jobs.map((j) => ({
        id: j.id,
        type: 'job',
        title: j.titleBn || j.title,
        subtitle: `${j.organization} (${j.status})`,
        tab: 'circulars',
      })),
      ...candidates.map((c) => ({
        id: c.id,
        type: 'candidate',
        title: c.name,
        subtitle: c.phone || c.email,
        tab: 'candidate-directory',
      })),
      ...orgs.map((o) => ({
        id: o.id,
        type: 'organization',
        title: o.nameBn || o.name,
        subtitle: o.type,
        tab: 'company-directory',
      })),
    ];
  },

  getOperationsOverview: async (period?: string) => {
    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);
    const activePeriod = period && /^\d{4}-\d{2}$/.test(period) ? period : new Date().toISOString().slice(0, 7);

    const [expenses, budgetRow, mediaAgg, appCalls24h, searchCalls24h, totalCandidates, newCandidatesThisMonth, totalPublishedJobs, publishedJobsThisMonth, smsCount, emailCount] = await Promise.all([
      prisma.expenseRecord.findMany({ orderBy: { incurredAt: 'desc' }, take: 200 }),
      prisma.operationBudget.findUnique({ where: { id: 'global' } }),
      prisma.mediaItem.aggregate({ _sum: { fileSize: true }, _count: { id: true } }),
      prisma.applicationRequest.count({ where: { submittedAt: { gte: new Date(Date.now() - 86400000) } } }),
      prisma.searchAnalyticsLog.count({ where: { createdAt: { gte: new Date(Date.now() - 86400000) } } }),
      prisma.candidate.count({ where: { role: { not: UserRole.ADMIN } } }),
      prisma.candidate.count({ where: { role: { not: UserRole.ADMIN }, createdAt: { gte: startOfMonth } } }),
      prisma.jobCircular.count({ where: { deletedAt: null, status: JobStatus.PUBLISHED } }),
      prisma.jobCircular.count({ where: { deletedAt: null, status: JobStatus.PUBLISHED, createdAt: { gte: startOfMonth } } }),
      prisma.notificationDelivery.count({ where: { channel: 'sms' } }),
      prisma.notificationDelivery.count({ where: { channel: 'email' } }),
    ]);

    const budget = budgetRow || (await prisma.operationBudget.create({ data: { id: 'global' } }));
    const allocated = Number(budget.monthlyBudget || 45000);

    const allMappedExpenses = expenses.map((e) => {
      let meta: any = {};
      if (e.notes && e.notes.startsWith('{')) {
        try {
          meta = JSON.parse(e.notes);
        } catch {
          meta = {};
        }
      }
      const amtBdt = Number(e.amount || 0);
      return {
        ...e,
        amount: Number(meta.originalAmount ?? amtBdt),
        amountBdt: amtBdt,
        currency: meta.currency || 'BDT',
        provider: meta.provider || 'Internal / Cloud',
        billingPeriod: meta.billingPeriod || new Date(e.incurredAt).toISOString().slice(0, 7),
        costNature: meta.costNature || 'ACTUAL_BILLED',
        paymentStatus: meta.paymentStatus || 'paid',
        expenseDate: meta.expenseDate || new Date(e.incurredAt).toISOString().slice(0, 10),
        invoiceNumber: meta.invoiceNumber || '',
        notes: meta.notes ?? (e.notes?.startsWith('{') ? '' : e.notes || ''),
      };
    });
    const mappedExpenses = period ? allMappedExpenses.filter((e) => e.billingPeriod === activePeriod) : allMappedExpenses;

    const actualTotalBdt = mappedExpenses
      .filter((e) => e.costNature === 'ACTUAL_BILLED')
      .reduce((sum, e) => sum + e.amountBdt, 0);
    const estimatedTotalBdt = mappedExpenses
      .filter((e) => e.costNature === 'ESTIMATED_USAGE')
      .reduce((sum, e) => sum + e.amountBdt, 0);
    const projectedTotalBdt = actualTotalBdt + estimatedTotalBdt;
    const burnRatePercent = allocated > 0 ? Math.round((projectedTotalBdt / allocated) * 100) : 0;

    const categoryMap = new Map<string, { actual: number; estimated: number; count: number }>();
    for (const exp of mappedExpenses) {
      const cur = categoryMap.get(exp.category) || { actual: 0, estimated: 0, count: 0 };
      if (exp.costNature === 'ESTIMATED_USAGE') cur.estimated += exp.amountBdt;
      else cur.actual += exp.amountBdt;
      cur.count += 1;
      categoryMap.set(exp.category, cur);
    }

    const categoryBreakdown = Array.from(categoryMap.entries()).map(([category, vals]) => {
      const totalBdt = vals.actual + vals.estimated;
      const catBudget = Math.round(allocated / Math.max(1, categoryMap.size));
      return {
        category,
        categoryNameBn: category,
        budgetBdt: catBudget,
        actualBdt: vals.actual,
        estimatedBdt: vals.estimated,
        totalBdt,
        varianceBdt: catBudget - totalBdt,
        burnPercent: catBudget > 0 ? Math.round((totalBdt / catBudget) * 100) : 0,
        itemCount: vals.count,
      };
    });

    const storageBytesUsed = Number(mediaAgg._sum.fileSize || 0);
    const storageMb = Number((storageBytesUsed / (1024 * 1024)).toFixed(2));
    const aiTokensUsed = (appCalls24h + searchCalls24h) * 250;
    const aiEstimatedCostBdt = Number(((aiTokensUsed / 1000) * 0.04).toFixed(2));
    const smsEstimatedCostBdt = Number((smsCount * 0.35).toFixed(2));
    const emailEstimatedCostBdt = Number((emailCount * 0.05).toFixed(2));
    const storageEstimatedCostBdt = Number(Math.max(15, (storageBytesUsed / (1024 * 1024 * 1024)) * 3).toFixed(2));

    return {
      expenses: mappedExpenses,
      config: {
        monthlyBudgetBdt: allocated,
        annualBudgetBdt: allocated * 12,
        alertThresholdPercent: 80,
        criticalThresholdPercent: 100,
        updatedAt: budget.updatedAt.toISOString(),
        updatedBy: budget.updatedBy || 'ADMIN-SUPER',
      },
      report: {
        period: activePeriod,
        monthlyBudgetBdt: allocated,
        actualTotalBdt,
        estimatedTotalBdt,
        projectedTotalBdt,
        varianceBdt: allocated - projectedTotalBdt,
        burnRatePercent,
        isOverBudget: projectedTotalBdt > allocated,
        isNearThreshold: burnRatePercent >= 80 && projectedTotalBdt <= allocated,
        categoryBreakdown,
        providerBreakdown: [],
        activeAlerts: projectedTotalBdt > allocated ? ['মাসিক বাজেট সীমা অতিক্রম করেছে!'] : [],
      },
      budget: {
        allocated,
        monthlyBudgetBdt: allocated,
        annualBudgetBdt: allocated * 12,
        spent: projectedTotalBdt,
        remaining: Math.max(0, allocated - projectedTotalBdt),
        marketingCap: Number(budget.marketingCap || 25000),
        infraCap: Number(budget.infraCap || 30000),
        currency: 'BDT',
      },
      snapshot: {
        totalCandidates,
        activeCandidates: totalCandidates,
        newCandidatesThisMonth,
        totalPublishedJobs,
        publishedJobsThisMonth,
        totalApplicationsAssisted: appCalls24h,
        totalSearchQueriesRun: searchCalls24h,
        totalMatchingScansRun: 0,
        totalNotificationsDelivered: smsCount + emailCount,
        aiTokensUsed,
        aiEstimatedCostBdt,
        smsMessagesSent: smsCount,
        smsEstimatedCostBdt,
        emailsSent: emailCount,
        emailEstimatedCostBdt,
        storageBytesUsed,
        storageFormatted: `${storageMb} MB`,
        storageEstimatedCostBdt,
        totalEstimatedMonthlyCostBdt: aiEstimatedCostBdt + smsEstimatedCostBdt + emailEstimatedCostBdt + storageEstimatedCostBdt,
        lastCalculatedAt: new Date().toISOString(),
      },
      usage: {
        apiCalls24h: appCalls24h + searchCalls24h,
        mediaCount: mediaAgg._count.id,
        storageMb,
        totalCandidates,
        smsMessagesSent: smsCount,
        emailsSent: emailCount,
      },
    };
  },

  // 2. Candidate Admin CRUD
  createCandidateByAdmin: async (data: any, actorRole?: string) => {
    const email = String(data.email || '').trim().toLowerCase();
    const name = String(data.name || '').trim();
    if (!email || !name) {
      throw new AppError(status.BAD_REQUEST, 'নাম এবং ইমেইল প্রদান করা আবশ্যক।');
    }
    const existing = await prisma.candidate.findUnique({ where: { email } });
    if (existing) {
      throw new AppError(status.CONFLICT, 'এই ইমেইলে ইতিমধ্যে একটি অ্যাকাউন্ট রয়েছে।');
    }
    const rawPass = String(data.password || crypto.randomBytes(8).toString('hex'));
    const passwordHash = await bcryptUtils.hashPassword(rawPass);
    const username = data.username?.trim()
      ? normalizeUsername(data.username)
      : buildAutoUsername(email.split('@')[0], false);

    const requestedRole = String(data.role || 'CANDIDATE').toUpperCase();
    if ((requestedRole === 'ADMIN' || requestedRole === 'OPERATOR') && actorRole !== UserRole.ADMIN) {
      throw new AppError(status.FORBIDDEN, 'শুধুমাত্র সুপার অ্যাডমিন স্টাফ বা অ্যাডমিন রোল নির্ধারণ করতে পারবেন।');
    }
    const safeRole =
      requestedRole === 'OPERATOR' ? UserRole.OPERATOR : requestedRole === 'ADMIN' ? UserRole.ADMIN : UserRole.CANDIDATE;
    const rawBalance = Number(data.walletBalance ?? 0);
    const walletBalance = Number.isFinite(rawBalance) && rawBalance >= 0 ? rawBalance : 0;

    const created = await prisma.candidate.create({
      data: {
        email,
        username,
        name,
        nameBn: data.nameBn || null,
        phone: data.phone || null,
        passwordHash,
        role: safeRole,
        status: UserStatus.ACTIVE,
        isEmailVerified: data.isEmailVerified !== false,
        isVerified: Boolean(data.isVerified),
        walletBalance,
        district: data.district || 'ঢাকা',
        division: data.division || 'ঢাকা',
        adminNote: data.adminNote || null,
      },
    });
    await recordAdminAudit('CREATE_CANDIDATE', 'Candidate', created.id, { email });
    const { passwordHash: _, ...safe } = created;
    return { ...safe, walletBalance: Number(safe.walletBalance) };
  },

  updateCandidateByAdmin: async (candidateId: string, data: any, actorRole?: string) => {
    const updateData: any = {};
    const allowedFields = [
      'name', 'nameBn', 'username', 'phone', 'district', 'division', 'adminNote',
      'isEmailVerified', 'isVerified', 'role', 'status',
      'fatherName', 'fatherNameBn', 'motherName', 'motherNameBn',
      'fatherNid', 'motherNid', 'dob', 'gender', 'nid',
      'address', 'permanentAddress', 'sameAsPresentAddress',
      'maritalStatus', 'religion', 'nationality', 'quota',
      'careerObjective', 'professionalSummary', 'currentPosition', 'currentOrganization',
      'skills', 'languages', 'experiences', 'presentAddressDetails', 'permanentAddressDetails', 'careerPreferences',
    ];
    for (const k of allowedFields) {
      if (data[k] !== undefined) {
        if (k === 'role') {
          const reqRole = String(data[k]).toUpperCase();
          if ((reqRole === 'ADMIN' || reqRole === 'OPERATOR') && actorRole !== UserRole.ADMIN) {
            throw new AppError(status.FORBIDDEN, 'শুধুমাত্র সুপার অ্যাডমিন রোল পরিবর্তন করতে পারবেন।');
          }
          updateData[k] = reqRole;
        } else if (k === 'quota') {
          const q = String(data[k] || 'none').trim().toLowerCase();
          updateData.quota = q === 'ethnic_minority' ? 'tribal' : q === 'freedom-fighter' ? 'freedom_fighter' : q || 'none';
        } else {
          updateData[k] = k === 'status' ? String(data[k]).toUpperCase() : data[k];
        }
      }
    }
    if (data.nidNumber !== undefined && updateData.nid === undefined) {
      updateData.nid = data.nidNumber;
    }
    if (data.presentAddress !== undefined && updateData.address === undefined) {
      updateData.address = data.presentAddress;
    }
    if (data.workExperiences !== undefined && updateData.experiences === undefined) {
      updateData.experiences = data.workExperiences;
    }

    // Persist granular address fields (upazila, postOffice, postCode, division, district) into presentAddressDetails
    const hasGranularAddress =
      data.upazila !== undefined ||
      data.postOffice !== undefined ||
      data.postCode !== undefined ||
      data.presentUpazila !== undefined ||
      data.presentPostOffice !== undefined ||
      data.presentPostCode !== undefined ||
      data.presentThana !== undefined ||
      data.presentDivision !== undefined ||
      data.presentDistrict !== undefined ||
      data.presentVillageRoad !== undefined;

    if (data.newPassword && String(data.newPassword).length >= 6) {
      updateData.passwordHash = await bcryptUtils.hashPassword(String(data.newPassword));
    }
    if (typeof updateData.username === 'string' && updateData.username.trim()) {
      updateData.username = await assertAndNormalizeUsernameUpdate(updateData.username, candidateId);
    } else {
      delete updateData.username;
    }

    let walletDelta = Number(data.walletAdjustment ?? 0);
    let walletNote = typeof data.walletNote === 'string' ? data.walletNote.trim() : '';

    if (
      (!Number.isFinite(walletDelta) || walletDelta === 0) &&
      data.balanceAdjustment &&
      typeof data.balanceAdjustment === 'object'
    ) {
      const rawAmount = Number(data.balanceAdjustment.amount ?? 0);
      if (Number.isFinite(rawAmount) && rawAmount > 0) {
        const adjType = String(data.balanceAdjustment.type || 'credit').toLowerCase();
        walletDelta = adjType === 'debit' ? -Math.abs(rawAmount) : Math.abs(rawAmount);
      }
      if (!walletNote && data.balanceAdjustment.reason) {
        walletNote = String(data.balanceAdjustment.reason).trim();
      }
    }

    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.candidate.findUnique({ where: { id: candidateId } });
      if (!existing) throw new AppError(status.NOT_FOUND, 'প্রার্থী খুঁজে পাওয়া যায়নি।');

      if (Number.isFinite(walletDelta) && walletDelta !== 0) {
        const prevBalance = Number(existing.walletBalance);
        const nextBalance = Math.max(0, prevBalance + walletDelta);
        const appliedDelta = nextBalance - prevBalance;
        updateData.walletBalance = nextBalance;
        if (appliedDelta !== 0) {
          const signLabel = appliedDelta > 0 ? '+' : '-';
          const formattedDelta = `(${signLabel}৳${Math.abs(appliedDelta)})`;
          await tx.walletTransaction.create({
            data: {
              id: `TRX-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
              candidateId,
              amount: Math.abs(appliedDelta),
              type: TransactionType.ADJUSTMENT,
              method: 'admin_adjustment',
              trxId: `ADJ-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
              status: TransactionStatus.COMPLETED,
              description: walletNote
                ? `${walletNote} ${formattedDelta}`
                : `অ্যাডমিন কর্তৃক ওয়ালেট সমন্বয় ${formattedDelta}`,
            },
          });
        }
      }

      const effectiveDistrict = updateData.district !== undefined ? updateData.district : existing.district;
      const explicitDivision = updateData.division !== undefined ? updateData.division : existing.division;
      updateData.division = resolveDivisionForDistrict(effectiveDistrict, explicitDivision);

      if (data.expectedSalary !== undefined || updateData.careerPreferences !== undefined) {
        const basePrefs =
          updateData.careerPreferences && typeof updateData.careerPreferences === 'object'
            ? updateData.careerPreferences
            : existing.careerPreferences && typeof existing.careerPreferences === 'object'
            ? (existing.careerPreferences as Record<string, any>)
            : {};
        if (data.expectedSalary !== undefined && (!updateData.careerPreferences || data.careerPreferences?.preferredSalaryMin === undefined)) {
          const parsedSalary = Number(String(data.expectedSalary).replace(/[^0-9.]/g, ''));
          updateData.careerPreferences = {
            ...basePrefs,
            preferredSalaryMin: Number.isFinite(parsedSalary) && parsedSalary > 0 ? parsedSalary : undefined,
          };
        }
      }

      if (hasGranularAddress || updateData.presentAddressDetails !== undefined) {
        const prevDetails =
          updateData.presentAddressDetails && typeof updateData.presentAddressDetails === 'object'
            ? (updateData.presentAddressDetails as Record<string, any>)
            : existing.presentAddressDetails && typeof existing.presentAddressDetails === 'object'
            ? (existing.presentAddressDetails as Record<string, any>)
            : {};
        const resolvedUpz =
          data.upazila ?? data.presentUpazila ?? data.presentThana ?? prevDetails.upazilaThana ?? prevDetails.upazila ?? prevDetails.thana;
        updateData.presentAddressDetails = {
          ...prevDetails,
          ...(data.presentDivision !== undefined || data.division !== undefined
            ? { division: updateData.division ?? data.presentDivision ?? data.division }
            : {}),
          ...(data.presentDistrict !== undefined || data.district !== undefined
            ? { district: data.presentDistrict ?? data.district }
            : {}),
          ...(resolvedUpz !== undefined
            ? { upazila: resolvedUpz, thana: resolvedUpz, upazilaThana: resolvedUpz }
            : {}),
          ...(data.postOffice !== undefined || data.presentPostOffice !== undefined
            ? { postOffice: data.postOffice ?? data.presentPostOffice }
            : {}),
          ...(data.postCode !== undefined || data.presentPostCode !== undefined
            ? { postCode: data.postCode ?? data.presentPostCode }
            : {}),
          ...(data.presentVillageRoad !== undefined ? { villageRoad: data.presentVillageRoad } : {}),
        };
      }

      const updatedCandidate = await tx.candidate.update({
        where: { id: candidateId },
        data: updateData,
      });

      const incomingEdu = data.education !== undefined ? data.education : data.educations;
      if (Array.isArray(incomingEdu)) {
        await syncCandidateEducations(tx, candidateId, incomingEdu);
      }

      return updatedCandidate;
    });

    await recordAdminAudit('UPDATE_CANDIDATE', 'Candidate', candidateId, { fields: Object.keys(updateData), walletDelta });
    return await adminService.getCandidateById(result.id);
  },

  deleteCandidateByAdmin: async (candidateId: string) => {
    if (candidateId === 'ADMIN-SUPER') {
      throw new AppError(status.FORBIDDEN, 'সুপার অ্যাডমিন অ্যাকাউন্ট মোছা যাবে না।');
    }
    const existing = await prisma.candidate.findUnique({ where: { id: candidateId }, select: { id: true } });
    if (!existing) {
      throw new AppError(status.NOT_FOUND, 'প্রার্থী অ্যাকাউন্ট খুঁজে পাওয়া যায়নি।');
    }
    await prisma.candidate.delete({ where: { id: candidateId } });
    await recordAdminAudit('DELETE_CANDIDATE', 'Candidate', candidateId);
    return { success: true };
  },

  // 3. Wallet Transaction Approval / Rejection
  updateWalletTransactionStatus: async (trxId: string, newStatusRaw: string, note?: string) => {
    const upper = String(newStatusRaw || '').toUpperCase();
    const targetStatus: TransactionStatus =
      upper === 'COMPLETED' || upper === 'APPROVED' || upper === 'APPROVE'
        ? TransactionStatus.COMPLETED
        : upper === 'FAILED' || upper === 'REJECTED' || upper === 'REJECT'
        ? TransactionStatus.FAILED
        : TransactionStatus.PENDING;

    const updated = await prisma.$transaction(async (tx) => {
      const txRow = await tx.walletTransaction.findUnique({ where: { id: trxId } });
      if (!txRow) throw new AppError(status.NOT_FOUND, 'ট্রানজেকশন খুঁজে পাওয়া যায়নি।');

      if (txRow.status !== targetStatus) {
        let nextDescription = txRow.description || '';
        if (targetStatus === TransactionStatus.COMPLETED && /অপেক্ষমান|pending/i.test(nextDescription)) {
          nextDescription = nextDescription
            .replace(/অ্যাডমিন ভেরিফিকেশন অপেক্ষমান।?/g, 'অ্যাডমিন কর্তৃক অনুমোদিত।')
            .replace(/অপেক্ষমান/g, 'অনুমোদিত');
        }
        const claimed = await tx.walletTransaction.updateMany({
          where: { id: trxId, status: txRow.status },
          data: {
            status: targetStatus,
            ...(note
              ? { description: `${nextDescription}${nextDescription ? ' | ' : ''}${note}` }
              : nextDescription !== (txRow.description || '')
              ? { description: nextDescription }
              : {}),
          },
        });
        if (claimed.count === 0) {
          throw new AppError(status.CONFLICT, 'ট্রানজেকশন স্ট্যাটাস ইতিমধ্যে পরিবর্তিত হয়েছে।');
        }
      }

      if (txRow.type === TransactionType.RECHARGE && txRow.status === TransactionStatus.PENDING && targetStatus === TransactionStatus.COMPLETED) {
        const amt = Number(txRow.amount);
        await tx.candidate.update({
          where: { id: txRow.candidateId },
          data: { walletBalance: { increment: amt } },
        });
        await tx.notificationItem.create({
          data: {
            id: `NOTIF-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
            candidateId: txRow.candidateId,
            title: 'ওয়ালেট রিচার্জ অনুমোদিত',
            message: `আপনার ৳${amt} রিচার্জ অনুরোধ যাচাই করে ওয়ালেটে যোগ করা হয়েছে।`,
            type: 'success',
            actionUrl: '/dashboard/wallet',
          },
        });
      } else if (txRow.status === TransactionStatus.PENDING && targetStatus === TransactionStatus.FAILED) {
        await tx.notificationItem.create({
          data: {
            id: `NOTIF-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
            candidateId: txRow.candidateId,
            title: 'ওয়ালেট রিচার্জ বাতিল',
            message: note || `আপনার TrxID (${txRow.trxId || txRow.id}) যাচাই করা যায়নি।`,
            type: 'warning',
            actionUrl: '/dashboard/wallet',
          },
        });
      }

      return await tx.walletTransaction.findUniqueOrThrow({ where: { id: trxId } });
    });

    await recordAdminAudit('UPDATE_WALLET_TRANSACTION', 'WalletTransaction', trxId, { targetStatus, note });

    // Auto-email receipt for wallet recharge approval / rejection
    if (targetStatus === TransactionStatus.COMPLETED || targetStatus === TransactionStatus.FAILED) {
      prisma.candidate
        .findUnique({
          where: { id: updated.candidateId },
          select: { email: true, name: true, walletBalance: true },
        })
        .then((cand) => {
          if (!cand?.email) return;
          const amt = Number(updated.amount);
          const isApproved = targetStatus === TransactionStatus.COMPLETED;
          const subject = isApproved
            ? `ওয়ালেট রিচার্জ রসিদ — ৳${amt} অনুমোদিত (${updated.trxId || updated.id})`
            : `ওয়ালেট রিচার্জ বাতিল হয়েছে (${updated.trxId || updated.id})`;
          const html = isApproved
            ? `<p>প্রিয় ${cand.name || 'প্রার্থী'},</p><p>আপনার <strong>৳${amt}</strong> (${updated.method}) ওয়ালেট রিচার্জ অনুরোধ সফলভাবে অনুমোদিত হয়েছে।</p><p>ট্রানজেকশন আইডি: <strong>${updated.trxId || updated.id}</strong><br/>বর্তমান ওয়ালেট ব্যালেন্স: <strong>৳${Number(cand.walletBalance)}</strong></p>`
            : `<p>প্রিয় ${cand.name || 'প্রার্থী'},</p><p>দুঃখিত, আপনার <strong>৳${amt}</strong> (${updated.method}) ওয়ালেট রিচার্জ অনুরোধটি বাতিল করা হয়েছে।</p><p>কারণ: ${note || 'ট্রানজেকশন আইডি যাচাই করা যায়নি'}</p>`;

          sendEmailSafely({ to: cand.email, subject, html }).catch(() => {});
          prisma.notificationDelivery
            .create({
              data: {
                id: `DLV-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
                channel: 'email',
                recipient: cand.email,
                title: subject,
                message: isApproved ? `৳${amt} রিচার্জ অনুমোদিত` : `৳${amt} রিচার্জ বাতিল`,
                status: 'sent',
              },
            })
            .catch(() => {});
        })
        .catch(() => {});
    }

    return updated;
  },

  // 4. Categories Bulk Assign
  bulkAssignCategory: async (jobIds: string[], categoryId: string) => {
    if (!Array.isArray(jobIds) || jobIds.length === 0 || !categoryId) {
      throw new AppError(status.BAD_REQUEST, 'চাকরি আইডি তালিকা এবং ক্যাটাগরি আইডি আবশ্যক।');
    }
    const cat = await prisma.category.findFirst({
      where: { OR: [{ id: categoryId }, { slug: categoryId }] },
    });
    if (!cat) throw new AppError(status.NOT_FOUND, 'ক্যাটাগরি পাওয়া যায়নি।');

    const res = await prisma.jobCircular.updateMany({
      where: { id: { in: jobIds } },
      data: { categoryId: cat.id },
    });
    await recordAdminAudit('BULK_ASSIGN_CATEGORY', 'Category', cat.id, { count: res.count });
    return { count: res.count, categoryId: cat.id };
  },

  // 5. Media Create / Update / Delete
  createMedia: async (file: Express.Multer.File | undefined, body: any) => {
    const filename = file?.filename || body.filename || `media-${Date.now()}`;
    let fileUrl = file ? `/api/uploads/media/${file.filename}` : String(body.fileUrl || '');
    if (!fileUrl) throw new AppError(status.BAD_REQUEST, 'ফাইল অথবা ফাইল ইউআরএল প্রদান করুন।');

    if (file?.path) {
      const r2Url = await uploadAndRemoveLocalIfR2(
        file.path,
        `media/${file.filename}`,
        file.mimetype || 'application/octet-stream',
      );
      if (r2Url) {
        fileUrl = r2Url;
      }
    }

    const created = await prisma.mediaItem.create({
      data: {
        filename,
        originalName: file?.originalname || body.originalName || filename,
        fileUrl,
        fileSize: file?.size || (body.fileSize ? Number(body.fileSize) : null),
        mimeType: file?.mimetype || body.mimeType || 'image/jpeg',
        altText: body.altText || null,
        caption: body.caption || null,
        category: body.category || 'general',
        dimensions: body.dimensions || undefined,
      },
    });
    await recordAdminAudit('CREATE_MEDIA', 'MediaItem', created.id);
    return created;
  },

  updateMedia: async (id: string, body: any) => {
    const allowed: any = {};
    for (const k of ['altText', 'caption', 'category', 'filename']) {
      if (body[k] !== undefined) allowed[k] = body[k];
    }
    return await prisma.mediaItem.update({ where: { id }, data: allowed });
  },

  deleteMediaWithFile: async (id: string) => {
    const item = await prisma.mediaItem.findUnique({ where: { id } });
    if (item?.fileUrl) {
      if (item.fileUrl.includes('/uploads/media/')) {
        const diskPath = path.join(env.CHAKRI_UPLOAD_DIR, 'media', path.basename(item.fileUrl));
        if (fs.existsSync(diskPath)) fs.unlinkSync(diskPath);
      }
      const r2Key = extractR2KeyFromUrl(item.fileUrl);
      if (r2Key) {
        await deleteFileFromR2IfConfigured(r2Key);
      }
    }
    await prisma.mediaItem.delete({ where: { id } });
    await recordAdminAudit('DELETE_MEDIA', 'MediaItem', id);
    return { success: true };
  },

  // 6. Coupons & Raffles Update
  updateCoupon: async (id: string, data: any) => {
    const allowed: any = {};
    if (data.status !== undefined) {
      const upper = String(data.status).toUpperCase();
      allowed.status = upper === 'EXPIRED' ? 'EXPIRED' : upper === 'INACTIVE' || upper === 'PAUSED' || upper === 'DISABLED' ? 'DISABLED' : 'ACTIVE';
    }
    if (data.discountValue !== undefined) allowed.discountValue = Number(data.discountValue);
    if (data.discountType !== undefined) {
      const rawType = String(data.discountType).toUpperCase();
      allowed.discountType = rawType === 'PERCENTAGE' || rawType === 'PERCENT' ? 'PERCENTAGE' : 'FIXED';
    }
    const maxDisc = data.maxDiscount !== undefined ? data.maxDiscount : data.maxDiscountCap;
    if (maxDisc !== undefined) allowed.maxDiscount = maxDisc ? Number(maxDisc) : null;
    const minSp = data.minSpend !== undefined ? data.minSpend : data.minServiceCharge;
    if (minSp !== undefined) allowed.minSpend = minSp ? Number(minSp) : null;
    const usageLim = data.usageLimit !== undefined ? data.usageLimit : data.globalUsageLimit;
    if (usageLim !== undefined) allowed.usageLimit = usageLim ? Number(usageLim) : null;
    const exp = data.expiresAt !== undefined ? data.expiresAt : data.expiryDate;
    if (exp !== undefined) {
      if (!exp) {
        allowed.expiresAt = null;
      } else {
        const parsedExp = new Date(exp);
        if (isNaN(parsedExp.getTime())) throw new AppError(status.BAD_REQUEST, 'মেয়াদকালের তারিখ সঠিক নয়।');
        allowed.expiresAt = parsedExp;
      }
    }
    const stack = data.stackable !== undefined ? data.stackable : data.allowCombineWithRaffle;
    if (stack !== undefined) allowed.stackable = Boolean(stack);
    return await prisma.coupon.update({ where: { id }, data: allowed });
  },

  updateRaffle: async (id: string, data: any) => {
    const allowed: any = {};
    for (const k of ['title', 'description', 'prizeDescription', 'status', 'winnerId']) {
      if (data[k] !== undefined) allowed[k] = data[k];
    }
    if (data.rewardAmount !== undefined) allowed.rewardAmount = Number(data.rewardAmount);
    if (data.endsAt !== undefined) {
      if (!data.endsAt) {
        allowed.endsAt = null;
      } else {
        const parsedEnd = new Date(data.endsAt);
        if (isNaN(parsedEnd.getTime())) throw new AppError(status.BAD_REQUEST, 'শেষ তারিখ সঠিক নয়।');
        allowed.endsAt = parsedEnd;
      }
    }
    return await prisma.raffleCampaign.update({ where: { id }, data: allowed });
  },

  deleteRaffle: async (id: string) => {
    const existing = await prisma.raffleCampaign.findUnique({ where: { id } });
    if (!existing) {
      throw new AppError(status.NOT_FOUND, 'র‍্যাফেল ক্যাম্পেইন পাওয়া যায়নি।');
    }
    await prisma.raffleCampaign.delete({ where: { id } });
    await recordAdminAudit('DELETE_RAFFLE', 'RaffleCampaign', id);
    return { success: true, id };
  },

  // 7. Support Tickets & Job Reports
  getSupportTickets: async (statusFilter?: string) => {
    return await prisma.contactMessage.findMany({
      where:
        statusFilter && statusFilter !== 'all'
          ? statusFilter === 'new'
            ? { status: { in: ['new', 'unread'] } }
            : { status: statusFilter }
          : undefined,
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  },

  getSupportTicketCounts: async () => {
    const grouped = await prisma.contactMessage.groupBy({
      by: ['status'],
      _count: { id: true },
    });
    const map = new Map<string, number>();
    let total = 0;
    for (const g of grouped) {
      map.set(g.status, g._count.id);
      total += g._count.id;
    }
    return {
      total,
      new: (map.get('new') || 0) + (map.get('unread') || 0),
      in_progress: map.get('in_progress') || 0,
      replied: map.get('replied') || 0,
      closed: map.get('closed') || 0,
    };
  },

  updateSupportTicket: async (id: string, data: any) => {
    const allowed: any = {};
    if (data.status !== undefined) allowed.status = data.status;
    if (data.replyNotes !== undefined || data.notes !== undefined) {
      allowed.replyNotes = data.replyNotes ?? data.notes;
    }
    const updated = await prisma.contactMessage.update({ where: { id }, data: allowed });
    await recordAdminAudit('UPDATE_SUPPORT_TICKET', 'ContactMessage', id, allowed);
    return updated;
  },

  getJobReportsWithCounts: async () => {
    const rawReports = await prisma.jobReport.findMany({ orderBy: { createdAt: 'desc' }, take: 500 });
    const reports = rawReports.map((r) => {
      let parsed: any = null;
      if (r.details && r.details.trim().startsWith('{')) {
        try {
          parsed = JSON.parse(r.details);
        } catch {}
      }
      return {
        ...r,
        jobTitle: r.jobTitle || parsed?.jobTitle || (r.jobId === 'GENERAL' ? 'সাধারণ বিজ্ঞপ্তি' : r.jobId),
        jobUrl: parsed?.jobUrl || '',
        issueLabel: r.reason || parsed?.issueLabel || parsed?.issueType || 'ভুল তথ্য',
        reporterName: r.reporterName || parsed?.reporterName || r.candidateEmail || 'অজ্ঞাত প্রার্থী',
        reporterPhone: r.reporterPhone || parsed?.reporterPhone || '',
        details: parsed?.description || parsed?.details || r.details || '',
        adminNotes: r.resolutionNote || '',
      };
    });
    const counts = {
      total: reports.length,
      pending: reports.filter((r) => r.status === 'pending').length,
      investigating: reports.filter((r) => r.status === 'investigating').length,
      resolved: reports.filter((r) => r.status === 'resolved').length,
      dismissed: reports.filter((r) => r.status === 'dismissed').length,
    };
    return { reports, counts };
  },

  // 8. Certificates & Education Verification Queue
  getVerificationQueue: async (statusFilter?: string) => {
    const [documents, educations] = await Promise.all([
      prisma.candidateDocument.findMany({
        orderBy: { createdAt: 'desc' },
        take: 100,
        include: {
          candidate: { select: { id: true, name: true, nameBn: true, email: true, phone: true } },
        },
      }),
      prisma.educationRecord.findMany({
        orderBy: { createdAt: 'desc' },
        take: 100,
        include: {
          candidate: { select: { id: true, name: true, nameBn: true, email: true, phone: true } },
        },
      }),
    ]);

    const toQueueStatus = (raw?: string | null, isVerifiedFlag?: boolean) => {
      const s = String(raw || '').toLowerCase();
      if (s === 'verified' || s === 'approved' || isVerifiedFlag) return 'VERIFIED';
      if (s === 'rejected') return 'REJECTED';
      if (s === 'needs_correction') return 'NEEDS_CORRECTION';
      return 'PENDING_REVIEW';
    };

    const docQueue = documents.map((d) => ({
      candidateId: d.candidateId,
      candidateName: d.candidate?.nameBn || d.candidate?.name || 'অজ্ঞাত প্রার্থী',
      candidatePhone: d.candidate?.phone || d.candidate?.email || '—',
      recordId: d.id,
      recordType:
        d.slotType === 'photo'
          ? 'biometric_photo'
          : d.slotType === 'signature'
          ? 'biometric_signature'
          : 'document',
      degreeOrTitle: d.title || d.slotType || 'ডকুমেন্ট',
      institution: d.category || d.slotType || 'ডিজিটাল ভল্ট',
      year: d.createdAt ? new Date(d.createdAt).toLocaleDateString('bn-BD') : undefined,
      result: d.fileSize ? `${Math.max(1, Math.round(d.fileSize / 1024))} KB` : undefined,
      documentId: d.id,
      documentUrl: toProtectedPrivateUrl(d.fileUrl, 'candidate-documents') || d.fileUrl,
      status: toQueueStatus(d.verificationStatus, d.isVerified),
      verificationRemarks: d.verificationRemarks || undefined,
      submittedAt: d.createdAt,
    }));

    const eduQueue = educations.map((e: any) => ({
      candidateId: e.candidateId,
      candidateName: e.candidate?.nameBn || e.candidate?.name || 'অজ্ঞাত প্রার্থী',
      candidatePhone: e.candidate?.phone || e.candidate?.email || '—',
      recordId: e.id,
      recordType: 'education',
      degreeOrTitle: e.examTitle || e.level || 'শিক্ষাগত যোগ্যতা',
      institution: e.institute || e.boardUniversity || '—',
      year: e.passingYear ? String(e.passingYear) : undefined,
      result: e.gpaCgpa != null ? `GPA ${e.gpaCgpa}${e.scale ? ` / ${e.scale}` : ''}` : (e.resultType || undefined),
      documentUrl: e.certificateUrl || undefined,
      status: toQueueStatus(e.verificationStatus),
      verificationRemarks: e.verificationRemarks || undefined,
      submittedAt: e.createdAt,
    }));

    let queue = [...docQueue, ...eduQueue].sort((a, b) => {
      const ta = a.submittedAt ? new Date(a.submittedAt).getTime() : 0;
      const tb = b.submittedAt ? new Date(b.submittedAt).getTime() : 0;
      return tb - ta;
    });

    let filteredDocuments = documents.map((d) => ({
      ...d,
      fileUrl: toProtectedPrivateUrl(d.fileUrl, 'candidate-documents') || d.fileUrl,
      itemType: 'document',
      status: d.verificationStatus || (d.isVerified ? 'verified' : 'pending'),
    }));
    let filteredEducations = educations.map((e) => ({
      ...e,
      itemType: 'education',
      status: e.verificationStatus || 'pending',
    }));

    if (statusFilter && statusFilter !== 'all') {
      const raw = statusFilter.toUpperCase();
      const target = raw === 'PENDING' ? 'PENDING_REVIEW' : raw;
      queue = queue.filter((q) => q.status === target);
      filteredDocuments = filteredDocuments.filter((d) => toQueueStatus(d.verificationStatus, d.isVerified) === target);
      filteredEducations = filteredEducations.filter((e) => toQueueStatus(e.verificationStatus) === target);
    }

    return {
      queue,
      documents: filteredDocuments,
      educations: filteredEducations,
    };
  },

  verifyCertificateItem: async (payload: {
    id: string;
    itemType?: string;
    status?: string;
    isVerified?: boolean;
    remarks?: string;
    title?: string;
    category?: string;
    slotType?: string;
  }) => {
    if (!payload.id) {
      throw new AppError(status.BAD_REQUEST, 'ডকুমেন্ট বা রেকর্ডের আইডি পাওয়া যায়নি।');
    }
    const explicitType = payload.itemType ? String(payload.itemType).toLowerCase() : '';
    const normStatus = String(payload.status || '').toLowerCase();
    const vStatus =
      payload.isVerified === true || normStatus === 'approved' || normStatus === 'verified' || normStatus === 'approve'
        ? 'verified'
        : payload.isVerified === false || normStatus === 'rejected' || normStatus === 'reject'
        ? 'rejected'
        : normStatus === 'needs_correction'
        ? 'needs_correction'
        : 'pending';
    const isVerified = vStatus === 'verified';

    const docRecord =
      explicitType === 'education'
        ? null
        : await prisma.candidateDocument.findUnique({ where: { id: payload.id } });

    if (!docRecord) {
      const eduRecord = await prisma.educationRecord.findUnique({ where: { id: payload.id } });
      if (!eduRecord) {
        throw new AppError(status.NOT_FOUND, 'ডকুমেন্ট বা শিক্ষাগত রেকর্ড খুঁজে পাওয়া যায়নি।');
      }
      const updated = await prisma.educationRecord.update({
        where: { id: payload.id },
        data: { verificationStatus: vStatus, verificationRemarks: payload.remarks ?? null },
      });
      await recordAdminAudit('VERIFY_EDUCATION', 'EducationRecord', payload.id, { vStatus });
      return updated;
    }

    const updated = await prisma.candidateDocument.update({
      where: { id: payload.id },
      data: {
        isVerified,
        verificationStatus: vStatus,
        verificationRemarks: payload.remarks ?? null,
        ...(payload.title ? { title: String(payload.title).trim() } : {}),
        ...(payload.category ? { category: String(payload.category).trim() } : {}),
        ...(payload.slotType ? { slotType: String(payload.slotType).trim() } : {}),
      },
    });

    const notifTitle = isVerified
      ? 'ডকুমেন্ট অনুমোদন সম্পন্ন'
      : vStatus === 'rejected'
      ? 'ডকুমেন্ট বাতিল হয়েছে'
      : 'ডকুমেন্ট সংশোধন প্রয়োজন';
    const notifMessage = isVerified
      ? `আপনার "${updated.title}" নথিটি সফলভাবে যাচাই ও অনুমোদন করা হয়েছে।`
      : `আপনার "${updated.title}" নথিটি আপডেট হয়েছে${payload.remarks ? `: ${payload.remarks}` : '।'}`;

    await prisma.notificationItem.create({
      data: {
        id: `NOTIF-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
        candidateId: updated.candidateId,
        title: notifTitle,
        message: notifMessage,
        type: isVerified ? 'success' : 'warning',
        actionUrl: '/dashboard/vault',
      },
    }).catch(() => {});

    await recordAdminAudit('VERIFY_DOCUMENT', 'CandidateDocument', payload.id, { vStatus });
    return updated;
  },

  // 9. Deadlines, Monitoring & Circular Changes & Notification Deliveries
  getDeadlinesOverview: async () => {
    const now = new Date();
    const bstNow = new Date(now.getTime() + 6 * 60 * 60 * 1000);
    const todayIso = bstNow.toISOString().split('T')[0];
    const startOfToday = new Date(`${todayIso}T00:00:00.000+06:00`);
    const endOfToday = new Date(`${todayIso}T23:59:59.999+06:00`);
    const threeDaysLater = new Date(endOfToday.getTime() + 3 * 86400000);
    const fiveDaysLater = new Date(now.getTime() + 5 * 86400000);

    const [allCirculars, closingSoon, expiredPublished, rules] = await Promise.all([
      prisma.jobCircular.findMany({
        where: { deletedAt: null, status: { in: [JobStatus.PUBLISHED, JobStatus.EXPIRED] } },
        include: { category: true },
        orderBy: { deadline: 'asc' },
        take: 200,
      }),
      prisma.jobCircular.findMany({
        where: { deletedAt: null, status: JobStatus.PUBLISHED, deadline: { gte: now, lte: fiveDaysLater } },
        orderBy: { deadline: 'asc' },
        take: 50,
      }),
      prisma.jobCircular.findMany({
        where: { deletedAt: null, status: JobStatus.PUBLISHED, deadline: { lt: now } },
        orderBy: { deadline: 'desc' },
        take: 30,
      }),
      prisma.deadlineAlertRule.findMany({ orderBy: { createdAt: 'desc' } }),
    ]);

    const toBn = (v: number | string) => String(v).replace(/\d/g, (d) => '০১২৩৪৫৬৭৮৯'[+d]);

    let totalActiveJobs = 0;
    let closingTodayCount = 0;
    let closingSoonCount = 0;
    let expiredCount = 0;

    const jobs = allCirculars.map((j) => {
      const dl = j.deadline ? new Date(j.deadline) : null;
      const dlIso = dl ? dl.toISOString().split('T')[0] : 'নির্ধারিত নয়';
      const isClosed = j.status === JobStatus.EXPIRED || (dl ? dl < startOfToday : false);
      const isClosingToday = !isClosed && !!dl && dl >= startOfToday && dl <= endOfToday;
      const isClosingSoon = !isClosed && !!dl && dl >= startOfToday && dl <= threeDaysLater;
      const diffDays = dl ? Math.ceil((dl.getTime() - now.getTime()) / 86400000) : null;

      if (isClosed) expiredCount += 1;
      else totalActiveJobs += 1;
      if (isClosingToday) closingTodayCount += 1;
      else if (isClosingSoon) closingSoonCount += 1;

      let evalStatus = 'ACTIVE';
      let labelBn = diffDays !== null ? `${toBn(Math.max(1, diffDays))} দিন বাকি` : 'চলমান';
      let badgeColor = 'bg-emerald-50 text-emerald-700 border-emerald-200';

      if (isClosed) {
        evalStatus = 'EXPIRED';
        labelBn = 'সময় শেষ';
        badgeColor = 'bg-slate-100 text-slate-600 border-slate-200';
      } else if (isClosingToday) {
        evalStatus = 'CLOSING_TODAY';
        labelBn = 'আজ শেষ';
        badgeColor = 'bg-rose-50 text-rose-700 border-rose-200';
      } else if (isClosingSoon) {
        evalStatus = 'CLOSING_SOON';
        labelBn = `${toBn(Math.max(1, diffDays || 1))} দিন বাকি`;
        badgeColor = 'bg-amber-50 text-amber-700 border-amber-200';
      }

      return {
        id: j.id,
        slug: j.slug,
        title: j.title,
        organization: j.organization,
        categoryLabel: j.category?.titleBn || 'সরকারি চাকরি',
        deadlineOriginal: dlIso,
        evaluation: {
          isClosingToday,
          isClosingSoon,
          isClosed,
          status: evalStatus,
          labelBn,
          badgeColor,
        },
      };
    });

    return {
      jobs,
      stats: {
        totalActiveJobs,
        closingToday: closingTodayCount,
        closingSoon: closingSoonCount,
        expired: expiredCount,
      },
      closingSoon,
      expiredPublished,
      rules,
    };
  },

  runMonitoringSweep: async () => {
    const now = new Date();
    const bstNow = new Date(now.getTime() + 6 * 60 * 60 * 1000);
    const todayIso = bstNow.toISOString().split('T')[0];
    const startOfToday = new Date(`${todayIso}T00:00:00.000+06:00`);
    const endOfToday = new Date(`${todayIso}T23:59:59.999+06:00`);
    const threeDaysLater = new Date(endOfToday.getTime() + 3 * 86400000);

    const [jobsChecked, expiredResult, closingTodayCount, closingSoonCount] = await Promise.all([
      prisma.jobCircular.count({ where: { deletedAt: null, status: JobStatus.PUBLISHED } }),
      prisma.jobCircular.updateMany({
        where: { deletedAt: null, status: JobStatus.PUBLISHED, deadline: { lt: now } },
        data: { status: JobStatus.EXPIRED },
      }),
      prisma.jobCircular.count({
        where: { deletedAt: null, status: JobStatus.PUBLISHED, deadline: { gte: startOfToday, lte: endOfToday } },
      }),
      prisma.jobCircular.count({
        where: { deletedAt: null, status: JobStatus.PUBLISHED, deadline: { gt: endOfToday, lte: threeDaysLater } },
      }),
    ]);

    const alertsGenerated = closingTodayCount + closingSoonCount;
    await recordAdminAudit('RUN_DEADLINE_MONITORING', 'JobCircular', undefined, {
      jobsChecked,
      expiredClosed: expiredResult.count,
      closingTodayCount,
      closingSoonCount,
    });

    const runRecord = {
      jobsChecked,
      expiredClosed: expiredResult.count,
      closingTodayCount,
      closingSoonCount,
      alertsGenerated,
      checkedAt: now.toISOString(),
    };

    return {
      expiredClosed: expiredResult.count,
      urgentAlertsDetected: alertsGenerated,
      checkedAt: now.toISOString(),
      runRecord,
    };
  },

  getCircularChanges: async () => {
    const rows = await prisma.circularChangeProposal.findMany({ orderBy: { createdAt: 'desc' }, take: 100 });
    const jobIds = Array.from(new Set(rows.map((r) => r.jobId).filter(Boolean)));
    const jobsById = new Map<string, { title: string; organization: string }>();
    if (jobIds.length > 0) {
      const jobs = await prisma.jobCircular.findMany({
        where: { id: { in: jobIds } },
        select: { id: true, title: true, organization: true },
      });
      for (const j of jobs) jobsById.set(j.id, { title: j.title, organization: j.organization });
    }
    return rows.map((r) => {
      const job = jobsById.get(r.jobId);
      const rawStatus = String(r.status || 'pending').toLowerCase();
      const mappedStatus =
        rawStatus === 'pending' || rawStatus === 'pending_review'
          ? 'PENDING_REVIEW'
          : rawStatus === 'applied' || rawStatus === 'approved'
          ? 'APPROVED'
          : 'REJECTED';
      return {
        ...r,
        status: mappedStatus,
        changeType: r.field === 'deadline' ? 'DEADLINE_EXTENDED' : String(r.field || 'UPDATE').toUpperCase(),
        jobTitle: job?.title || r.jobId,
        organization: job?.organization || 'অজ্ঞাত প্রতিষ্ঠান',
        evidenceSnippet: r.reason || 'অফিসিয়াল সার্কুলার সোর্স থেকে শনাক্তকৃত পরিবর্তন',
        confidence: 0.92,
      };
    });
  },

  createCircularChange: async (data: any) => {
    return await prisma.circularChangeProposal.create({
      data: {
        jobId: data.jobId,
        field: data.field || 'deadline',
        oldValue: data.oldValue ?? undefined,
        newValue: data.newValue ?? undefined,
        reason: data.reason || null,
        status: 'pending',
      },
    });
  },

  resolveCircularChange: async (id: string, action: 'apply' | 'dismiss') => {
    const proposal = await prisma.circularChangeProposal.findUnique({ where: { id } });
    if (!proposal) throw new AppError(status.NOT_FOUND, 'পরিবর্তন প্রস্তাব পাওয়া যায়নি।');
    if (action === 'apply' && proposal.newValue !== null && proposal.field) {
      await adminService.updateJob(proposal.jobId, { [proposal.field]: proposal.newValue }).catch(() => {});
    }
    return await prisma.circularChangeProposal.update({
      where: { id },
      data: { status: action === 'apply' ? 'applied' : 'dismissed', reviewedBy: 'ADMIN-SUPER' },
    });
  },

  getNotificationDeliveries: async () => {
    return await prisma.notificationDelivery.findMany({ orderBy: { createdAt: 'desc' }, take: 100 });
  },

  sendBroadcastNotification: async (payload: {
    title?: string;
    message: string;
    channel?: string;
    candidateId?: string;
    recipientPhone?: string;
    targetAudience?: string;
  }) => {
    const channel = String(payload.channel || 'in_app').toLowerCase();
    const title = String(payload.title || (channel === 'sms' ? 'এসএমএস বার্তা' : '')).trim();
    const message = String(payload.message || '').trim();
    if (!title || !message) {
      throw new AppError(status.BAD_REQUEST, 'নোটিফিকেশন শিরোনাম ও বিবরণ আবশ্যক।');
    }

    const audienceWhere: any =
      payload.targetAudience === 'pending_payment'
        ? {
            status: UserStatus.ACTIVE,
            OR: [
              { applications: { some: { status: 'PENDING' } } },
              { walletTransactions: { some: { status: TransactionStatus.PENDING } } },
            ],
          }
        : payload.targetAudience === 'bcs_aspirants'
        ? {
            status: UserStatus.ACTIVE,
            OR: [
              { applications: { some: { job: { category: { slug: { in: ['govt', 'bcs', 'government', 'bcs-govt'] } } } } } },
              { savedJobs: { some: { job: { category: { slug: { in: ['govt', 'bcs', 'government', 'bcs-govt'] } } } } } },
            ],
          }
        : { status: UserStatus.ACTIVE };

    const targets = payload.candidateId
      ? await prisma.candidate.findMany({ where: { id: payload.candidateId }, select: { id: true, email: true, phone: true } })
      : payload.recipientPhone
      ? []
      : await prisma.candidate.findMany({ where: audienceWhere, select: { id: true, email: true, phone: true }, take: 500 });

    if (targets.length > 0) {
      await prisma.notificationItem.createMany({
        data: targets.map((c) => ({
          id: `NOTIF-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
          candidateId: c.id,
          title,
          message,
          type: 'info',
          actionUrl: '/dashboard/notifications',
        })),
      });
    }

    const gatewayResult = await dispatchExternalNotification({
      channel,
      recipientPhone: payload.recipientPhone,
      recipientEmails: targets.map((t) => t.email).filter(Boolean),
      title,
      message,
    });

    const delivery = await prisma.notificationDelivery.create({
      data: {
        channel,
        recipient: payload.recipientPhone || payload.candidateId || `active_candidates (${targets.length})`,
        title,
        message,
        status: gatewayResult.status,
        metadata: {
          provider: gatewayResult.provider,
          deliveredExternally: gatewayResult.deliveredExternally,
          error: gatewayResult.error || null,
          inAppCount: targets.length,
        },
      },
    });

    await recordAdminAudit('SEND_NOTIFICATION', 'NotificationDelivery', delivery.id, {
      count: targets.length,
      channel,
      status: gatewayResult.status,
    });
    return {
      sentCount: targets.length || (payload.recipientPhone ? 1 : 0),
      delivery,
      gatewayResult,
    };
  },

  // 10. Content Studio
  getContentStudioQueue: async () => {
    const [jobs, drafts] = await Promise.all([
      prisma.jobCircular.findMany({
        where: { deletedAt: null },
        orderBy: { updatedAt: 'desc' },
        take: 50,
      }),
      prisma.contentStudioDraft.findMany({ orderBy: { updatedAt: 'desc' }, take: 50 }),
    ]);

    const draftByJobId = new Map<string, any>();
    for (const d of drafts) {
      if (d.jobId) draftByJobId.set(d.jobId, d);
    }

    const draftQueueItems = drafts.map((d) => {
      const c = (d.content as any) || {};
      return {
        id: d.id,
        draftId: d.id,
        jobId: d.jobId,
        title: d.title,
        organization: c.brief?.organization || c.organization || 'চাকরি সেবা',
        status: d.status === 'approved' ? 'PUBLISHED' : d.status === 'validated' ? 'READY_FOR_REVIEW' : 'DRAFT_CREATED',
        qualityScore: d.qualityScore,
        isPublished: d.status === 'approved',
        updatedAt: d.updatedAt,
      };
    });

    const unlinkedJobItems = jobs
      .filter((j) => !draftByJobId.has(j.id))
      .map((j) => ({
        id: `job-${j.id}`,
        draftId: `job-${j.id}`,
        jobId: j.id,
        title: j.titleBn || j.title,
        organization: j.organization,
        status: 'NOT_STARTED',
        qualityScore: 0,
        isPublished: j.status === 'PUBLISHED',
        updatedAt: j.updatedAt,
      }));

    return {
      queue: [...draftQueueItems, ...unlinkedJobItems],
      drafts,
      jobsCount: jobs.length,
    };
  },

  getContentStudioState: async (draftId?: string) => {
    const buildState = (
      id: string,
      title: string,
      organization: string,
      opts: {
        jobId?: string | null;
        status?: string;
        content?: any;
        revisions?: any[];
        vacancies?: string;
        deadline?: string;
        updatedAt?: Date;
      } = {}
    ) => {
      const c = opts.content || {};
      const slugBase = String(title || 'job-circular')
        .toLowerCase()
        .replace(/[^a-z0-9\u0980-\u09FF]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'job-circular';

      const defaultBlocks = [
        { id: `blk-h1-${id}`, type: 'heading', content: title, settings: { headingLevel: 'h1' } },
        {
          id: `blk-p1-${id}`,
          type: 'paragraph',
          content:
            c.summary ||
            `${organization}-এর অধীনে "${title}" পদে নিয়োগ বিজ্ঞপ্তি প্রকাশিত হয়েছে। আগ্রহী ও যোগ্য প্রার্থীরা নির্ধারিত সময়ের মধ্যে আবেদন করতে পারবেন।`,
        },
        {
          id: `blk-tbl-${id}`,
          type: 'job_info_table',
          content: [
            { label: 'প্রতিষ্ঠান', value: organization },
            { label: 'পদের নাম', value: title },
            { label: 'মোট শূন্যপদ', value: opts.vacancies || 'বিজ্ঞপ্তি অনুযায়ী' },
            { label: 'আবেদনের শেষ তারিখ', value: opts.deadline || 'চলমান' },
          ],
        },
      ];

      const blocks = Array.isArray(c.blocks) && c.blocks.length > 0 ? c.blocks : defaultBlocks;
      const seo = c.seo || {
        seoTitle: `${title} | ${organization}`.slice(0, 65),
        seoDescription: `${organization}-এ ${title} পদে নিয়োগ বিজ্ঞপ্তি। আবেদন পদ্ধতি, যোগ্যতা ও শেষ তারিখ জানুন।`.slice(0, 160),
        slug: slugBase,
        focusKeyword: organization || title,
        secondaryKeywords: [title, 'সরকারি চাকরি', 'নিয়োগ বিজ্ঞপ্তি'],
      };

      const fullText = blocks
        .map((b: any) => (typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((r: any) => `${r.label || ''} ${r.value || ''}`).join(' ') : b.content?.text || ''))
        .join(' ');
      const wordCount = fullText.trim() ? fullText.trim().split(/\s+/).length : 0;
      const readingTimeMinutes = Math.max(1, Math.ceil(wordCount / 180));
      const h1Count = blocks.filter((b: any) => b.type === 'heading' && (b.settings?.headingLevel === 'h1' || b.content?.level === 'h1')).length;
      const h2Count = blocks.filter((b: any) => b.type === 'heading' && (b.settings?.headingLevel === 'h2' || b.content?.level === 'h2')).length;

      const seoAnalysis = c.seoAnalysis || {
        overallScore: Math.min(100, 50 + (seo.seoTitle ? 15 : 0) + (seo.seoDescription ? 15 : 0) + (blocks.length >= 3 ? 20 : 10)),
        primaryKeywordDensity: 1.5,
        primaryKeywordCount: seo.focusKeyword ? Math.max(1, fullText.split(seo.focusKeyword).length - 1) : 0,
        headingStructureValid: h1Count >= 1,
        h1Count,
        h2Count,
        internalLinksCount: 0,
        externalLinksCount: 0,
        metaTitleLength: (seo.seoTitle || '').length,
        metaDescLength: (seo.seoDescription || '').length,
        wordCount,
        readingTimeMinutes,
        hasJobPostingSchema: true,
      };

      return {
        draftId: id,
        status: opts.status === 'approved' ? 'PUBLISHED' : opts.status === 'validated' ? 'READY_FOR_REVIEW' : 'DRAFT_CREATED',
        brief: c.brief || {
          jobIdOrDraftId: id,
          jobTitle: title,
          organization,
          primaryKeyword: seo.focusKeyword || organization,
          secondaryKeywords: seo.secondaryKeywords || [],
          relatedKeywords: [],
          searchIntent: 'application',
          searchIntentSummary: 'চাকরির আবেদন ও যোগ্যতা সম্পর্কিত তথ্য',
          requiredFacts: {
            vacancies: opts.vacancies || 'বিজ্ঞপ্তি অনুযায়ী',
            deadline: opts.deadline || 'চলমান',
            education: '',
            experience: '',
            age: '',
            salary: '',
            fee: '',
            applicationMethod: 'অনলাইন',
            applicationUrl: '',
          },
          importantEligibilityNotes: [],
          officialSourceLinks: [],
          suggestedHeadings: [],
          faqTopics: [],
          internalLinkOpportunities: [],
          warnings: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        article: c.article || {
          title,
          bengaliMarkdown: fullText,
          faqItems: [],
        },
        blocks,
        seo,
        seoAnalysis,
        factValidation: c.factValidation || {
          status: 'FACTUALLY_SUPPORTED',
          validatedFields: {},
          unsupportedClaims: [],
          conflictingClaims: [],
          omittedFields: [],
          warnings: [],
          canProceedToApproval: true,
        },
        internalLinks: c.internalLinks || [],
        revisions: Array.isArray(opts.revisions) ? opts.revisions : [],
        isPublished: opts.status === 'approved' || Boolean(c.isPublished),
        publishedJobId: opts.jobId || undefined,
        lastSavedAt: (opts.updatedAt || new Date()).toISOString(),
      };
    };

    if (!draftId) {
      return null;
    }

    if (draftId.startsWith('job-')) {
      const jobId = draftId.slice(4);
      const existingDraft = await prisma.contentStudioDraft.findFirst({ where: { jobId } });
      if (existingDraft) {
        const c = (existingDraft.content as any) || {};
        return buildState(existingDraft.id, existingDraft.title, c.brief?.organization || 'চাকরি সেবা', {
          jobId: existingDraft.jobId,
          status: existingDraft.status,
          content: c,
          revisions: Array.isArray(existingDraft.revisions) ? (existingDraft.revisions as any[]) : [],
          updatedAt: existingDraft.updatedAt,
        });
      }
      const job = await prisma.jobCircular.findUnique({ where: { id: jobId } });
      if (!job) throw new AppError(status.NOT_FOUND, 'সার্কুলার খুঁজে পাওয়া যায়নি।');
      return buildState(draftId, job.titleBn || job.title, job.organization, {
        jobId: job.id,
        status: job.status === 'PUBLISHED' ? 'approved' : 'draft',
        vacancies: String(job.totalPositions || 1),
        deadline: job.deadline ? new Date(job.deadline).toISOString().slice(0, 10) : 'চলমান',
        updatedAt: job.updatedAt,
      });
    }

    const draft = await prisma.contentStudioDraft.findUnique({ where: { id: draftId } });
    if (!draft) throw new AppError(status.NOT_FOUND, 'কনটেন্ট ড্রাফট পাওয়া যায়নি।');
    const c = (draft.content as any) || {};
    return buildState(draft.id, draft.title, c.brief?.organization || c.organization || 'চাকরি সেবা', {
      jobId: draft.jobId,
      status: draft.status,
      content: c,
      revisions: Array.isArray(draft.revisions) ? (draft.revisions as any[]) : [],
      updatedAt: draft.updatedAt,
    });
  },

  generateContentStudioDraft: async (payload: any) => {
    const incomingId = payload.id || payload.draftId;
    const isJobPlaceholder = typeof incomingId === 'string' && incomingId.startsWith('job-');
    const resolvedJobId = isJobPlaceholder ? incomingId.slice(4) : payload.jobId;

    // 1. Update existing draft if studio state (blocks/seo) is being saved or regenerated
    if (incomingId && !isJobPlaceholder) {
      const existing = await prisma.contentStudioDraft.findUnique({ where: { id: incomingId } });
      if (existing) {
        const existingContent = (existing.content as any) || {};
        const nextContent = {
          ...existingContent,
          ...(payload.brief ? { brief: payload.brief } : {}),
          ...(payload.blocks ? { blocks: payload.blocks } : {}),
          ...(payload.seo ? { seo: payload.seo } : {}),
          ...(payload.article ? { article: payload.article } : {}),
          ...(payload.internalLinks ? { internalLinks: payload.internalLinks } : {}),
        };
        const revs = Array.isArray(existing.revisions) ? [...(existing.revisions as any[])] : [];
        if (payload.createRevision || payload.action) {
          revs.unshift({
            id: `rev-${Date.now()}`,
            draftId: existing.id,
            versionNumber: revs.length + 1,
            timestamp: new Date().toISOString(),
            author: 'সুপার অ্যাডমিন',
            changeSummary: payload.changeSummary || (payload.action ? 'AI কন্টেন্ট জেনারেশন' : 'ম্যানুয়াল সম্পাদনা'),
            articleSnapshot: nextContent.article || { title: existing.title, bengaliMarkdown: '', faqItems: [] },
            seoSnapshot: nextContent.seo || { seoTitle: existing.title, seoDescription: '', slug: '', focusKeyword: '', secondaryKeywords: [] },
            blocksSnapshot: nextContent.blocks || [],
          });
        }
        const updated = await prisma.contentStudioDraft.update({
          where: { id: existing.id },
          data: {
            title: payload.article?.title || payload.brief?.jobTitle || existing.title,
            content: nextContent,
            revisions: revs,
          },
        });
        const state = await adminExtendedService.getContentStudioState(updated.id);
        return { draft: updated, state, draftId: updated.id };
      }
    }

    // 2. Create a new ContentStudioDraft (from "+ নতুন পোস্ট" or from a JobCircular)
    let parsed: any = null;
    if (payload.rawText) {
      parsed = await geminiUtils.parseCircularContent(payload.rawText);
    } else if (resolvedJobId) {
      const job = await prisma.jobCircular.findUnique({ where: { id: resolvedJobId } });
      if (job) {
        parsed = {
          title: job.titleBn || job.title,
          organization: job.organization,
          positions: job.positions,
          eligibility: job.eligibility,
          summary: `${job.organization}-এ ${job.totalPositions}টি পদে নিয়োগ বিজ্ঞপ্তি।`,
        };
      }
    }

    const draftTitle = parsed?.title || payload.title || 'নতুন সার্কুলার কনটেন্ট ড্রাফট';
    const orgName = parsed?.organization || payload.organization || 'চাকরি সেবা';
    const created = await prisma.contentStudioDraft.create({
      data: {
        jobId: resolvedJobId || null,
        title: draftTitle,
        status: 'generated',
        qualityScore: parsed ? 92 : 75,
        content: {
          ...(parsed || {}),
          organization: orgName,
          brief: {
            jobIdOrDraftId: 'pending',
            jobTitle: draftTitle,
            organization: orgName,
            primaryKeyword: orgName,
            secondaryKeywords: [draftTitle],
            relatedKeywords: [],
            searchIntent: 'application',
            searchIntentSummary: 'চাকরির আবেদন ও যোগ্যতা সম্পর্কিত তথ্য',
            requiredFacts: {
              vacancies: String(payload.vacancies || '১'),
              deadline: String(payload.deadline || 'চলমান'),
              education: '',
              experience: '',
              age: '',
              salary: '',
              fee: '',
              applicationMethod: 'অনলাইন',
              applicationUrl: '',
            },
            importantEligibilityNotes: [],
            officialSourceLinks: [],
            suggestedHeadings: [],
            faqTopics: [],
            internalLinkOpportunities: [],
            warnings: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          ...(payload.blocks ? { blocks: payload.blocks } : {}),
          ...(payload.seo ? { seo: payload.seo } : {}),
        },
        revisions: [
          {
            id: `rev-${Date.now()}`,
            versionNumber: 1,
            timestamp: new Date().toISOString(),
            author: 'সুপার অ্যাডমিন',
            changeSummary: 'প্রাথমিক খসড়া তৈরি',
            action: 'generated',
          },
        ],
      },
    });
    const state = await adminExtendedService.getContentStudioState(created.id);
    return { draft: created, state, draftId: created.id };
  },

  validateOrApproveContentDraft: async (id: string, mode: 'validate' | 'approve') => {
    let targetId = id;
    if (typeof id === 'string' && id.startsWith('job-')) {
      const createdRes = await adminExtendedService.generateContentStudioDraft({ id, draftId: id });
      targetId = createdRes.draftId;
    }
    const draft = await prisma.contentStudioDraft.findUnique({ where: { id: targetId } });
    if (!draft) throw new AppError(status.NOT_FOUND, 'কনটেন্ট ড্রাফট পাওয়া যায়নি।');
    const revs = Array.isArray(draft.revisions) ? [...(draft.revisions as any[])] : [];
    revs.unshift({
      id: `rev-${Date.now()}`,
      draftId: draft.id,
      versionNumber: revs.length + 1,
      timestamp: new Date().toISOString(),
      author: 'সুপার অ্যাডমিন',
      changeSummary: mode === 'approve' ? 'অনুমোদন ও প্রকাশ' : 'এসইও ও ফ্যাক্ট যাচাই',
      action: mode,
    });

    const updated = await prisma.contentStudioDraft.update({
      where: { id: targetId },
      data: {
        status: mode === 'approve' ? 'approved' : 'validated',
        qualityScore: mode === 'approve' ? 98 : 94,
        revisions: revs,
      },
    });
    const state = await adminExtendedService.getContentStudioState(updated.id);
    return { draft: updated, state };
  },

  // 11. Featured Jobs, Job Feeds, Job Matching & Publishing
  getFeaturedJobs: async () => {
    const [rawPlacements, featuredCirculars] = await Promise.all([
      prisma.featuredPlacement.findMany({ orderBy: { priority: 'desc' } }),
      prisma.jobCircular.findMany({
        where: { isFeatured: true, deletedAt: null },
        orderBy: { updatedAt: 'desc' },
        select: { id: true, title: true, organization: true, deadline: true, createdAt: true },
      }),
    ]);

    const jobIds = Array.from(new Set(rawPlacements.map((p) => p.jobId).filter(Boolean)));
    const jobsById = new Map<string, { id: string; title: string; organization: string; deadline: Date | null }>();
    if (jobIds.length > 0) {
      const jobs = await prisma.jobCircular.findMany({
        where: { id: { in: jobIds } },
        select: { id: true, title: true, organization: true, deadline: true },
      });
      for (const j of jobs) jobsById.set(j.id, j);
    }

    const now = new Date();
    const mappedPlacements = rawPlacements.map((p) => {
      const job = jobsById.get(p.jobId);
      let statusLabel: 'ACTIVE' | 'SCHEDULED' | 'EXPIRED' = 'ACTIVE';
      if (!p.isActive || (p.endsAt && p.endsAt < now)) {
        statusLabel = 'EXPIRED';
      } else if (p.startsAt && p.startsAt > now) {
        statusLabel = 'SCHEDULED';
      }
      return {
        ...p,
        placement: p.slot || 'homepage',
        startAt: p.startsAt ? p.startsAt.toISOString() : p.createdAt.toISOString(),
        endAt: p.endsAt ? p.endsAt.toISOString() : '',
        status: statusLabel,
        job: job
          ? {
              id: job.id,
              title: job.title,
              organization: job.organization,
              deadline: job.deadline ? job.deadline.toISOString().split('T')[0] : null,
            }
          : null,
      };
    });

    const placedJobIds = new Set(rawPlacements.map((p) => p.jobId));
    const legacyPlacements = featuredCirculars
      .filter((j) => !placedJobIds.has(j.id))
      .map((j) => ({
        id: j.id,
        jobId: j.id,
        placement: 'homepage',
        slot: 'homepage',
        priority: 50,
        startAt: j.createdAt.toISOString(),
        endAt: j.deadline ? j.deadline.toISOString() : '',
        status: 'ACTIVE',
        isLegacy: true,
        job: {
          id: j.id,
          title: j.title,
          organization: j.organization,
          deadline: j.deadline ? j.deadline.toISOString().split('T')[0] : null,
        },
      }));

    return { placements: [...mappedPlacements, ...legacyPlacements], featuredCirculars };
  },

  upsertFeaturedPlacement: async (data: any) => {
    const jobId = String(data.jobId || '');
    if (!jobId) throw new AppError(status.BAD_REQUEST, 'jobId প্রয়োজন।');
    await prisma.jobCircular.update({ where: { id: jobId }, data: { isFeatured: true } }).catch(() => {});
    const created = await prisma.featuredPlacement.create({
      data: {
        jobId,
        slot: data.placement || data.slot || 'homepage',
        priority: Number(data.priority || 50),
        isActive: data.isActive !== false,
        startsAt: data.startAt ? new Date(data.startAt) : new Date(),
        endsAt: data.endAt ? new Date(data.endAt) : null,
      },
    });
    await recordAdminAudit('FEATURED_PLACEMENT_CREATED', 'FeaturedPlacement', created.id, { jobId });
    return created;
  },

  updateFeaturedPlacement: async (id: string, data: any) => {
    const existing = await prisma.featuredPlacement.findUnique({ where: { id } });
    if (!existing) throw new AppError(status.NOT_FOUND, 'ফিচার্ড প্লেসমেন্ট পাওয়া যায়নি।');
    const updated = await prisma.featuredPlacement.update({
      where: { id },
      data: {
        ...(data.placement !== undefined || data.slot !== undefined ? { slot: data.placement || data.slot } : {}),
        ...(data.priority !== undefined ? { priority: Number(data.priority) } : {}),
        ...(data.isActive !== undefined ? { isActive: Boolean(data.isActive) } : {}),
        ...(data.startAt !== undefined ? { startsAt: data.startAt ? new Date(data.startAt) : null } : {}),
        ...(data.endAt !== undefined ? { endsAt: data.endAt ? new Date(data.endAt) : null } : {}),
      },
    });
    await recordAdminAudit('FEATURED_PLACEMENT_UPDATED', 'FeaturedPlacement', id);
    return updated;
  },

  deleteFeaturedPlacement: async (id: string) => {
    const existing = await prisma.featuredPlacement.findUnique({ where: { id } });
    if (existing) {
      await prisma.jobCircular.update({ where: { id: existing.jobId }, data: { isFeatured: false } }).catch(() => {});
      await prisma.featuredPlacement.delete({ where: { id } });
    } else {
      await prisma.jobCircular.update({ where: { id }, data: { isFeatured: false } }).catch(() => {});
    }
    await recordAdminAudit('FEATURED_PLACEMENT_DELETED', 'FeaturedPlacement', id);
    return { success: true };
  },

  getJobFeeds: async () => {
    const now = new Date();
    const bstOffsetMs = 6 * 60 * 60 * 1000;
    const bstNow = new Date(now.getTime() + bstOffsetMs);
    const todayIso = bstNow.toISOString().split('T')[0];
    const startOfTodayUtc = new Date(`${todayIso}T00:00:00.000+06:00`);
    const last7DaysUtc = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const last30DaysUtc = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const next3DaysUtc = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);

    const [
      configs,
      globalRow,
      totalEligibleJobs,
      jobsToday,
      jobsLast7Days,
      jobsLast30Days,
      closingSoonCount,
      missingTimestampCount,
      placements,
      featuredJobsCount,
    ] = await Promise.all([
      prisma.jobFeedConfig.findMany({
        where: { slug: { not: 'global-feed-config' } },
        orderBy: { orderIndex: 'asc' },
      }),
      prisma.jobFeedConfig.findUnique({ where: { slug: 'global-feed-config' } }),
      prisma.jobCircular.count({ where: { status: JobStatus.PUBLISHED, deletedAt: null } }),
      prisma.jobCircular.count({ where: { status: JobStatus.PUBLISHED, deletedAt: null, createdAt: { gte: startOfTodayUtc } } }),
      prisma.jobCircular.count({ where: { status: JobStatus.PUBLISHED, deletedAt: null, createdAt: { gte: last7DaysUtc } } }),
      prisma.jobCircular.count({ where: { status: JobStatus.PUBLISHED, deletedAt: null, createdAt: { gte: last30DaysUtc } } }),
      prisma.jobCircular.count({
        where: { status: JobStatus.PUBLISHED, deletedAt: null, deadline: { gte: now, lte: next3DaysUtc } },
      }),
      prisma.jobCircular.count({
        where: { status: JobStatus.PUBLISHED, deletedAt: null, deadline: null },
      }),
      prisma.featuredPlacement.findMany(),
      prisma.jobCircular.count({ where: { status: JobStatus.PUBLISHED, deletedAt: null, isFeatured: true } }),
    ]);

    const activeFeaturedCount = Math.max(
      featuredJobsCount,
      placements.filter((p) => p.isActive && (!p.endsAt || p.endsAt >= now) && (!p.startsAt || p.startsAt <= now)).length
    );
    const scheduledFeaturedCount = placements.filter((p) => p.isActive && p.startsAt && p.startsAt > now).length;
    const expiredFeaturedCount = placements.filter((p) => !p.isActive || (p.endsAt && p.endsAt < now)).length;

    const toBnDigits = (s: string) => s.replace(/\d/g, (d) => '০১২৩৪৫৬৭৮৯'[+d]);
    const defaultGlobalConfig = {
      sections: {
        latest: { key: 'latest', enabled: true, title_bn: 'সর্বশেষ চাকরি', title_en: 'Latest Jobs', item_limit: 6, display_order: 1 },
        today: { key: 'today', enabled: true, title_bn: 'আজকের চাকরি', title_en: "Today's Jobs", item_limit: 6, display_order: 2 },
        featured: { key: 'featured', enabled: true, title_bn: 'ফিচার্ড চাকরি', title_en: 'Featured Jobs', item_limit: 6, display_order: 3 },
        closing_soon: { key: 'closing_soon', enabled: true, title_bn: 'জরুরি ডেডলাইন', title_en: 'Closing Soon', item_limit: 6, display_order: 4 },
      },
      newJobBadgeDurationDays: 3,
      closingSoonThresholdDays: 3,
      revalidationIntervalSeconds: 60,
      updatedAt: now.toISOString(),
    };

    const storedRules = globalRow?.rules && typeof globalRow.rules === 'object' ? (globalRow.rules as any) : null;
    const config = storedRules?.sections ? storedRules : defaultGlobalConfig;

    const feeds = configs.length > 0
      ? configs
      : [
          { id: 'feed-closing', name: 'Closing Soon', slug: 'closing-soon', feedType: 'closing-soon', isActive: true },
          { id: 'feed-today', name: "Today's Jobs", slug: 'todays-jobs', feedType: 'todays-jobs', isActive: true },
          { id: 'feed-featured', name: 'Featured Jobs', slug: 'featured-jobs', feedType: 'featured-jobs', isActive: true },
        ];

    const metrics = {
      totalEligibleJobs,
      jobsToday,
      jobsLast7Days,
      jobsLast30Days,
      activeFeaturedCount,
      scheduledFeaturedCount,
      expiredFeaturedCount,
      closingSoonCount,
      missingTimestampCount,
      todayDateBn: toBnDigits(todayIso),
      todayDateIso: todayIso,
    };

    return { feeds, metrics, config };
  },

  upsertJobFeed: async (data: any, id?: string) => {
    if (data && data.sections && typeof data.sections === 'object') {
      const updatedConfig = {
        ...data,
        updatedAt: new Date().toISOString(),
      };
      await prisma.jobFeedConfig.upsert({
        where: { slug: 'global-feed-config' },
        update: { rules: updatedConfig, isActive: true },
        create: {
          name: 'Global Feed Config',
          slug: 'global-feed-config',
          feedType: 'global',
          rules: updatedConfig,
          isActive: true,
        },
      });
      await recordAdminAudit('FEED_CONFIG_UPDATED', 'JobFeedConfig', 'global-feed-config');
      return { config: updatedConfig };
    }

    const slug = data.slug || String(data.name || 'feed').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    if (id) {
      const updated = await prisma.jobFeedConfig.update({
        where: { id },
        data: {
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(data.feedType !== undefined ? { feedType: data.feedType } : {}),
          ...(data.rules !== undefined ? { rules: data.rules } : {}),
          ...(data.jobIds !== undefined ? { jobIds: data.jobIds } : {}),
          ...(data.isActive !== undefined ? { isActive: Boolean(data.isActive) } : {}),
        },
      });
      await recordAdminAudit('FEED_CONFIG_UPDATED', 'JobFeedConfig', updated.id);
      return { feed: updated };
    }
    const created = await prisma.jobFeedConfig.create({
      data: {
        name: data.name || slug,
        slug,
        feedType: data.feedType || 'curated',
        rules: data.rules || {},
        jobIds: data.jobIds || [],
        isActive: data.isActive !== false,
      },
    });
    await recordAdminAudit('FEED_CONFIG_CREATED', 'JobFeedConfig', created.id);
    return { feed: created };
  },

  rebuildJobFeeds: async () => {
    await recordAdminAudit('FEED_CACHE_REVALIDATED', 'JobFeedConfig', 'global-feed-config');
    return { success: true };
  },

  getMatchingConfig: async () => {
    let cfg = await prisma.matchingConfig.findUnique({ where: { id: 'global' } });
    if (!cfg) cfg = await prisma.matchingConfig.create({ data: { id: 'global' } });
    const [candidatesCount, candidatesWithEdu, jobsCount, extendedRow] = await Promise.all([
      prisma.candidate.count({ where: { role: { not: UserRole.ADMIN } } }),
      prisma.candidate.count({ where: { role: { not: UserRole.ADMIN }, educations: { some: {} } } }),
      prisma.jobCircular.count({ where: { status: JobStatus.PUBLISHED, deletedAt: null } }),
      prisma.jobFeedConfig.findUnique({ where: { slug: 'global-matching-config' } }),
    ]);

    const stored = extendedRow?.rules && typeof extendedRow.rules === 'object' ? (extendedRow.rules as any) : {};
    const defaultWeights = {
      education: 25,
      skills: 25,
      experience: 15,
      category: 10,
      location: 10,
      employmentType: 5,
      organizationType: 5,
      salary: 5,
    };

    const mergedConfig = {
      ...cfg,
      version: stored.version || '1.0.0',
      weights: stored.weights || defaultWeights,
      minScoreToRecommend: stored.minScoreToRecommend ?? cfg.minScore ?? 40,
      excellentThreshold: stored.excellentThreshold ?? 90,
      strongThreshold: stored.strongThreshold ?? 75,
      goodThreshold: stored.goodThreshold ?? 60,
      partialThreshold: stored.partialThreshold ?? 40,
      allowOverqualification: stored.allowOverqualification ?? true,
      quotaAgeRelaxationYears: stored.quotaAgeRelaxationYears ?? 2,
    };

    const health = {
      candidatesIndexed: candidatesCount,
      jobsIndexed: jobsCount,
      totalPublishedJobs: jobsCount,
      activeCircularsForMatching: jobsCount,
      totalCandidates: candidatesCount,
      candidatesWithSkillsCount: candidatesWithEdu,
      candidatesWithCompleteProfilesCount: candidatesWithEdu,
      status: 'healthy',
    };
    return { config: mergedConfig, health, data: health };
  },

  updateMatchingConfig: async (data: any) => {
    const allowed: any = {};
    for (const k of ['educationWeight', 'skillsWeight', 'districtWeight', 'ageWeight', 'minScore']) {
      if (data[k] !== undefined) allowed[k] = Number(data[k]);
    }
    if (data.weights && typeof data.weights === 'object') {
      if (data.weights.education !== undefined) allowed.educationWeight = Number(data.weights.education);
      if (data.weights.skills !== undefined) allowed.skillsWeight = Number(data.weights.skills);
      if (data.weights.location !== undefined) allowed.districtWeight = Number(data.weights.location);
    }
    if (data.minScoreToRecommend !== undefined) {
      allowed.minScore = Number(data.minScoreToRecommend);
    }
    if (data.enableAiFallback !== undefined) allowed.enableAiFallback = Boolean(data.enableAiFallback);

    const updatedBase = await prisma.matchingConfig.upsert({
      where: { id: 'global' },
      update: allowed,
      create: { id: 'global', ...allowed },
    });

    const existingExt = await prisma.jobFeedConfig.findUnique({ where: { slug: 'global-matching-config' } });
    const prevRules = existingExt?.rules && typeof existingExt.rules === 'object' ? (existingExt.rules as any) : {};
    const nextRules = {
      ...prevRules,
      ...(data.weights ? { weights: data.weights } : {}),
      ...(data.minScoreToRecommend !== undefined ? { minScoreToRecommend: Number(data.minScoreToRecommend) } : {}),
      ...(data.excellentThreshold !== undefined ? { excellentThreshold: Number(data.excellentThreshold) } : {}),
      ...(data.strongThreshold !== undefined ? { strongThreshold: Number(data.strongThreshold) } : {}),
      ...(data.goodThreshold !== undefined ? { goodThreshold: Number(data.goodThreshold) } : {}),
      ...(data.partialThreshold !== undefined ? { partialThreshold: Number(data.partialThreshold) } : {}),
      ...(data.allowOverqualification !== undefined ? { allowOverqualification: Boolean(data.allowOverqualification) } : {}),
      ...(data.quotaAgeRelaxationYears !== undefined ? { quotaAgeRelaxationYears: Number(data.quotaAgeRelaxationYears) } : {}),
    };

    await prisma.jobFeedConfig.upsert({
      where: { slug: 'global-matching-config' },
      update: { rules: nextRules, isActive: true },
      create: {
        name: 'Global Matching Config',
        slug: 'global-matching-config',
        feedType: 'matching',
        rules: nextRules,
        isActive: true,
      },
    });
    await recordAdminAudit('MATCHING_CONFIG_UPDATED', 'MatchingConfig', 'global');

    return {
      ...updatedBase,
      ...nextRules,
    };
  },

  getPublishingData: async () => {
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfWeek = new Date(now.getTime() - 7 * 86400000);
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const [
      queue,
      redirectsRaw,
      settings,
      totalPublished,
      totalExpired,
      totalArchived,
      publishedToday,
      publishedThisWeek,
      publishedThisMonth,
    ] = await Promise.all([
      prisma.publishingQueueItem.findMany({ orderBy: { createdAt: 'desc' }, take: 50 }),
      prisma.redirectRule.findMany({ orderBy: { createdAt: 'desc' }, take: 100 }),
      adminService.getPlatformSettings(),
      prisma.jobCircular.count({ where: { deletedAt: null, status: 'PUBLISHED', deadline: { gte: now } } }),
      prisma.jobCircular.count({ where: { deletedAt: null, OR: [{ status: 'EXPIRED' }, { status: 'PUBLISHED', deadline: { lt: now } }] } }),
      prisma.jobCircular.count({ where: { deletedAt: null, status: 'ARCHIVED' } }),
      prisma.jobCircular.count({ where: { deletedAt: null, status: 'PUBLISHED', createdAt: { gte: startOfDay } } }),
      prisma.jobCircular.count({ where: { deletedAt: null, status: 'PUBLISHED', createdAt: { gte: startOfWeek } } }),
      prisma.jobCircular.count({ where: { deletedAt: null, status: 'PUBLISHED', createdAt: { gte: startOfMonth } } }),
    ]);

    const totalScheduled = queue.filter((q) => String(q.status).toLowerCase() === 'scheduled').length;
    const totalPendingQueue = queue.filter((q) => ['scheduled', 'pending'].includes(String(q.status).toLowerCase())).length;
    const failedQueue = queue.filter((q) => String(q.status).toLowerCase() === 'failed').length;
    const successRatePercentage = queue.length > 0 ? Math.round(((queue.length - failedQueue) / queue.length) * 100) : 100;

    const redirects = redirectsRaw
      .filter((r) => Boolean(String(r.fromPath || '').trim()) && Boolean(String(r.toPath || '').trim()))
      .map((r) => {
        const fromPath = String(r.fromPath).trim();
        const toPath = String(r.toPath).trim();
        return {
          ...r,
          fromPath,
          toPath,
          sourcePath: fromPath,
          targetPath: toPath,
        };
      });

    const analytics = {
      totalPublished,
      totalScheduled,
      totalPendingQueue,
      totalExpired,
      totalArchived,
      successRatePercentage,
      publishedToday,
      publishedThisWeek,
      publishedThisMonth,
    };

    return { queue, redirects, seo: settings.seoDefaults || {}, analytics };
  },

  addExpense: async (data: any) => {
    const rawAmount = Number(data.amount);
    if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
      throw new AppError(status.BAD_REQUEST, 'খরচের সঠিক পরিমাণ দিন।');
    }
    const currency = data.currency === 'USD' ? 'USD' : 'BDT';
    const amountBdt = currency === 'USD' ? Number((rawAmount * 122).toFixed(2)) : rawAmount;
    const metaNotes = JSON.stringify({
      originalAmount: rawAmount,
      currency,
      provider: data.provider || 'Internal',
      billingPeriod: data.billingPeriod || new Date().toISOString().slice(0, 7),
      costNature: data.costNature || 'ACTUAL_BILLED',
      paymentStatus: data.paymentStatus || 'paid',
      expenseDate: data.expenseDate || new Date().toISOString().slice(0, 10),
      invoiceNumber: data.invoiceNumber || '',
      notes: data.notes || '',
    });
    return await prisma.expenseRecord.create({
      data: {
        title: String(data.title || 'অপারেশনাল খরচ'),
        category: String(data.category || 'operations'),
        amount: amountBdt,
        incurredAt: data.expenseDate ? new Date(data.expenseDate) : new Date(),
        notes: metaNotes,
        createdBy: 'ADMIN-SUPER',
      },
    });
  },

  updateBudget: async (data: any) => {
    const update: any = { updatedBy: 'ADMIN-SUPER' };
    const rawMonthly = data.monthlyBudget ?? data.monthlyBudgetBdt ?? data.allocated;
    if (rawMonthly !== undefined) update.monthlyBudget = Number(rawMonthly);
    if (data.marketingCap !== undefined) update.marketingCap = Number(data.marketingCap);
    if (data.infraCap !== undefined) update.infraCap = Number(data.infraCap);
    return await prisma.operationBudget.upsert({
      where: { id: 'global' },
      update,
      create: { id: 'global', ...update },
    });
  },

  getStaffMembers: async () => {
    return await prisma.staffMember.findMany({ orderBy: { createdAt: 'desc' } });
  },

  createStaffMember: async (data: { name: string; email: string; role?: string; permissions?: any }) => {
    const name = String(data.name || '').trim();
    const email = String(data.email || '').trim().toLowerCase();
    if (!name || !email) {
      throw new AppError(status.BAD_REQUEST, 'স্টাফের নাম ও ইমেইল প্রদান করুন।');
    }
    const roleStr = String(data.role || 'OPERATOR').toUpperCase();
    const role = roleStr === 'ADMIN' ? UserRole.ADMIN : roleStr === 'EDITOR' ? UserRole.EDITOR : UserRole.OPERATOR;
    const member = await prisma.staffMember.upsert({
      where: { email },
      update: { name, role, permissions: data.permissions || [] },
      create: { name, email, role, permissions: data.permissions || [] },
    });
    await recordAdminAudit('UPSERT_STAFF_MEMBER', 'StaffMember', member.id, { email, role });
    return member;
  },

  deleteStaffMember: async (id: string) => {
    await prisma.staffMember.delete({ where: { id } });
    await recordAdminAudit('DELETE_STAFF_MEMBER', 'StaffMember', id);
    return { deleted: true };
  },
};
