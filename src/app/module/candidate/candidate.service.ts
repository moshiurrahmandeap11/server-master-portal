import crypto from 'crypto';
import status from 'http-status';
import path from 'path';
import fs from 'fs';
import { prisma } from '../../lib/prisma';
import { env } from '../../config/env';
import { DocumentType, TransactionStatus, TransactionType } from '../../../generated/prisma';
import { geminiUtils } from '../../utils/gemini';
import { uploadBufferToR2IfConfigured, toProtectedPrivateUrl } from '../../utils/r2Storage';
import { sendEmailSafely } from '../../utils/mailer';
import { evaluatePositionEligibility, getCandidateAgeBounds, computeProfileCompleteness } from '../../utils/eligibility';
import { assertAndNormalizeUsernameUpdate } from '../../utils/username';
import { formatEducationRecord, sortEducationsHighestFirst, syncCandidateEducations } from '../../utils/educationSync';
import { resolveDivisionForDistrict } from '../../utils/bdLocation';
import AppError from '../../errorHelpers/AppError';
import { IUpdateCandidateProfilePayload, IEducationPayload, IDocumentPayload } from './candidate.interface';

export const candidateService = {
  getProfile: async (candidateId: string) => {
    const profile = await prisma.candidate.findUnique({
      where: { id: candidateId },
      include: {
        educations: { orderBy: { passingYear: 'desc' } },
        documents: { orderBy: { createdAt: 'desc' } },
        savedJobs: { include: { job: true } },
      },
    });

    if (!profile) {
      throw new AppError(status.NOT_FOUND, 'প্রোফাইল খুঁজে পাওয়া যায়নি।');
    }

    const { passwordHash: _, ...safeProfile } = profile;
    const mappedEducations = sortEducationsHighestFirst(
      (safeProfile.educations || []).map(formatEducationRecord),
    );
    const prefs = (safeProfile as any).careerPreferences || {};

    const toProtectedDocUrl = (raw?: string | null): string | null =>
      toProtectedPrivateUrl(raw, 'candidate-documents');

    const photo = toProtectedDocUrl((safeProfile as any).photoUrl || (safeProfile as any).avatarUrl);
    const signature = toProtectedDocUrl((safeProfile as any).signatureUrl);

    return {
      ...safeProfile,
      photoUrl: photo,
      avatarUrl: photo,
      signatureUrl: signature,
      nidFrontUrl: toProtectedDocUrl((safeProfile as any).nidFrontUrl),
      nidBackUrl: toProtectedDocUrl((safeProfile as any).nidBackUrl),
      fatherNidUrl: toProtectedDocUrl((safeProfile as any).fatherNidUrl),
      motherNidUrl: toProtectedDocUrl((safeProfile as any).motherNidUrl),
      nagorikCertificateUrl: toProtectedDocUrl((safeProfile as any).nagorikCertificateUrl),
      birthCertificateUrl: toProtectedDocUrl((safeProfile as any).birthCertificateUrl),
      characterCertificateUrl: toProtectedDocUrl((safeProfile as any).characterCertificateUrl),
      quotaCertificateUrl: toProtectedDocUrl((safeProfile as any).quotaCertificateUrl),
      education: mappedEducations,
      educations: mappedEducations,
      skills: (safeProfile as any).skills || [],
      experiences: (safeProfile as any).experiences || [],
      documents: (safeProfile.documents || []).map((d: any) => {
        const safeUrl = toProtectedDocUrl(d.fileUrl) || d.fileUrl;
        return {
          ...d,
          fileUrl: safeUrl,
          dataUrl: safeUrl,
          type: d.slotType || (d.type === 'PHOTO_300x300' ? 'photo' : d.type === 'SIGNATURE_300x80' ? 'signature' : String(d.type).toLowerCase()),
        };
      }),
      careerPreferences: prefs,
      expectedSalary: prefs?.preferredSalaryMin ? String(prefs.preferredSalaryMin) : '',
      division: resolveDivisionForDistrict(safeProfile.district, safeProfile.division),
      summary: safeProfile.professionalSummary ?? prefs?.summary ?? '',
      walletBalance: Number(safeProfile.walletBalance || 0),
      profileCompleteness: computeProfileCompleteness(safeProfile as any),
    };
  },

  getNotifications: async (candidateId: string) => {
    const items = await prisma.notificationItem.findMany({
      where: { candidateId },
      orderBy: { createdAt: 'desc' },
    });
    return items.map((n) => ({
      ...n,
      read: n.isRead,
      date: n.createdAt.toISOString(),
      link: n.actionUrl || undefined,
    }));
  },

  markNotificationsRead: async (candidateId: string, notificationId?: string, markAll = false) => {
    if (markAll || !notificationId) {
      await prisma.notificationItem.updateMany({
        where: { candidateId, isRead: false },
        data: { isRead: true },
      });
    } else {
      await prisma.notificationItem.updateMany({
        where: { id: notificationId, candidateId },
        data: { isRead: true },
      });
    }
    return { updated: true };
  },

  deleteNotification: async (candidateId: string, notificationId?: string, clearAll = false) => {
    if (clearAll || !notificationId) {
      await prisma.notificationItem.deleteMany({ where: { candidateId } });
    } else {
      await prisma.notificationItem.deleteMany({ where: { id: notificationId, candidateId } });
    }
    return { deleted: true };
  },

  updateProfile: async (candidateId: string, payload: any) => {
    const allowedColumns = [
      'name',
      'nameBn',
      'username',
      'phone',
      'district',
      'division',
      'avatarUrl',
      'photoUrl',
      'nidFrontUrl',
      'nidBackUrl',
      'fatherNidUrl',
      'motherNidUrl',
      'nagorikCertificateUrl',
      'birthCertificateUrl',
      'characterCertificateUrl',
      'fatherName',
      'fatherNameBn',
      'motherName',
      'motherNameBn',
      'fatherNid',
      'motherNid',
      'dob',
      'gender',
      'nid',
      'address',
      'permanentAddress',
      'sameAsPresentAddress',
      'maritalStatus',
      'religion',
      'nationality',
      'signatureUrl',
      'quota',
      'quotaCertificateUrl',
      'skills',
      'languages',
      'experiences',
      'presentAddressDetails',
      'permanentAddressDetails',
      'careerObjective',
      'professionalSummary',
      'currentPosition',
      'currentOrganization',
      'careerPreferences',
    ];
    const updateData: Record<string, any> = {};
    for (const col of allowedColumns) {
      if (payload[col] !== undefined) {
        updateData[col] = payload[col];
      }
    }
    if (payload.summary !== undefined && payload.professionalSummary === undefined) {
      updateData.professionalSummary = payload.summary;
    }
    if (payload.photoUrl === '' || payload.photoUrl === null) {
      updateData.avatarUrl = '';
    }

    // GUARD-2: Unique phone and nid check on profile update (HTTP 409)
    if (typeof updateData.phone === 'string' && updateData.phone.trim()) {
      const cleanPhone = updateData.phone
        .trim()
        .replace(/[০-৯]/g, (d: string) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)))
        .replace(/[\s\-+]/g, '')
        .replace(/^88/, '');
      updateData.phone = cleanPhone;
      const phoneConflict = await prisma.candidate.findFirst({
        where: { phone: cleanPhone, id: { not: candidateId } },
        select: { id: true },
      });
      if (phoneConflict) {
        throw new AppError(status.CONFLICT, 'এই মোবাইল নম্বরটি অন্য একটি অ্যাকাউন্টে ব্যবহৃত হচ্ছে।');
      }
    } else if (updateData.phone === '') {
      updateData.phone = null;
    }

    if (typeof updateData.nid === 'string' && updateData.nid.trim()) {
      const cleanNid = updateData.nid.trim();
      updateData.nid = cleanNid;
      const nidConflict = await prisma.candidate.findFirst({
        where: { nid: cleanNid, id: { not: candidateId } },
        select: { id: true },
      });
      if (nidConflict) {
        throw new AppError(status.CONFLICT, 'এই এনআইডি (NID) নম্বরটি অন্য একটি অ্যাকাউন্টে ব্যবহৃত হচ্ছে।');
      }
    } else if (updateData.nid === '') {
      updateData.nid = null;
    }

    if (typeof updateData.username === 'string' && updateData.username.trim()) {
      updateData.username = await assertAndNormalizeUsernameUpdate(updateData.username, candidateId);
    } else {
      delete updateData.username;
    }

    const incomingEdu = payload.education !== undefined ? payload.education : payload.educations;

    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.candidate.findUnique({
        where: { id: candidateId },
        select: { district: true, division: true, careerPreferences: true },
      });

      const effectiveDistrict = updateData.district !== undefined ? updateData.district : existing?.district;
      const explicitDivision = updateData.division !== undefined ? updateData.division : existing?.division;
      if (updateData.district !== undefined || updateData.division !== undefined || existing) {
        updateData.division = resolveDivisionForDistrict(effectiveDistrict, explicitDivision);
      }

      if ((payload as any).expectedSalary !== undefined) {
        const prevPrefs =
          updateData.careerPreferences && typeof updateData.careerPreferences === 'object'
            ? updateData.careerPreferences
            : existing?.careerPreferences && typeof existing.careerPreferences === 'object'
            ? (existing.careerPreferences as Record<string, any>)
            : {};
        const numericSalary = Number(String((payload as any).expectedSalary).replace(/[^0-9.]/g, ''));
        updateData.careerPreferences = {
          ...prevPrefs,
          preferredSalaryMin: Number.isFinite(numericSalary) && numericSalary > 0 ? numericSalary : undefined,
        };
      }

      // 1. Update Candidate table fields
      await tx.candidate.update({
        where: { id: candidateId },
        data: updateData,
      });

      // 2. Sync Education records if provided in payload
      if (Array.isArray(incomingEdu)) {
        await syncCandidateEducations(tx, candidateId, incomingEdu);
      }

      return await tx.candidate.findUnique({
        where: { id: candidateId },
        include: {
          educations: { orderBy: { passingYear: 'desc' } },
          documents: { orderBy: { createdAt: 'desc' } },
          savedJobs: { include: { job: true } },
        },
      });
    });

    if (!updated) {
      throw new AppError(status.NOT_FOUND, 'প্রোফাইল আপডেট করতে ব্যর্থ হয়েছে।');
    }

    const { passwordHash: _, ...safeProfile } = updated;
    const mappedEducations = sortEducationsHighestFirst(
      (safeProfile.educations || []).map(formatEducationRecord),
    );
    const updatedPrefs = (safeProfile as any).careerPreferences || {};

    return {
      ...safeProfile,
      division: resolveDivisionForDistrict(safeProfile.district, safeProfile.division),
      education: mappedEducations,
      educations: mappedEducations,
      skills: (safeProfile as any).skills || [],
      experiences: (safeProfile as any).experiences || [],
      documents: (safeProfile.documents || []).map((d: any) => ({
        ...d,
        dataUrl: d.fileUrl,
        type: d.slotType || (d.type === 'PHOTO_300x300' ? 'photo' : d.type === 'SIGNATURE_300x80' ? 'signature' : String(d.type).toLowerCase()),
      })),
      careerPreferences: updatedPrefs,
      expectedSalary: updatedPrefs?.preferredSalaryMin ? String(updatedPrefs.preferredSalaryMin) : '',
      summary: safeProfile.professionalSummary ?? updatedPrefs?.summary ?? '',
      walletBalance: Number(safeProfile.walletBalance || 0),
      profileCompleteness: computeProfileCompleteness(safeProfile as any),
    };
  },

  // Educations CRUD
  addEducation: async (candidateId: string, payload: IEducationPayload) => {
    return await prisma.educationRecord.create({
      data: {
        ...payload,
        candidateId,
      },
    });
  },

  deleteEducation: async (candidateId: string, educationId: string) => {
    const record = await prisma.educationRecord.findFirst({
      where: { id: educationId, candidateId },
    });

    if (!record) {
      throw new AppError(status.NOT_FOUND, 'শিক্ষাগত তথ্য খুঁজে পাওয়া যায়নি।');
    }

    await prisma.educationRecord.delete({ where: { id: educationId } });
    return { success: true };
  },

  // Documents Vault
  addDocument: async (candidateId: string, payload: IDocumentPayload) => {
    return await prisma.candidateDocument.create({
      data: {
        ...payload,
        candidateId,
      },
    });
  },

  deleteDocument: async (candidateId: string, documentId: string) => {
    const doc = await prisma.candidateDocument.findFirst({
      where: { id: documentId, candidateId },
    });

    if (!doc) {
      throw new AppError(status.NOT_FOUND, 'ডকুমেন্ট খুঁজে পাওয়া যায়নি।');
    }

    await prisma.candidateDocument.delete({ where: { id: documentId } });
    return { success: true };
  },

  // Saved Jobs Bookmark
  toggleSaveJob: async (candidateId: string, jobId: string, action?: 'save' | 'unsave') => {
    const existing = await prisma.savedJob.findUnique({
      where: { candidateId_jobId: { candidateId, jobId } },
    });

    if (action === 'unsave' || (!action && existing)) {
      if (existing) {
        await prisma.savedJob.delete({ where: { id: existing.id } });
      }
      const remaining = await prisma.savedJob.findMany({ where: { candidateId }, select: { jobId: true } });
      return {
        saved: false,
        savedIds: remaining.map((r) => r.jobId),
        message: 'চাকরিটি বুকমার্ক তালিকা থেকে সরানো হয়েছে।',
      };
    }

    if (!existing) {
      await prisma.savedJob.create({ data: { candidateId, jobId } });
    }
    const remaining = await prisma.savedJob.findMany({ where: { candidateId }, select: { jobId: true } });
    return {
      saved: true,
      savedIds: remaining.map((r) => r.jobId),
      message: 'চাকরিটি সফলভাবে বুকমার্ক করা হয়েছে।',
    };
  },

  getSavedJobs: async (candidateId: string) => {
    const rows = await prisma.savedJob.findMany({
      where: { candidateId },
      include: { job: true },
      orderBy: { createdAt: 'desc' },
    });
    return {
      savedIds: rows.map((r) => r.jobId),
      items: rows,
    };
  },

  // Skills CRUD
  getSkills: async (candidateId: string) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { skills: true },
    });
    return Array.isArray(candidate?.skills) ? (candidate?.skills as any[]) : [];
  },

  addSkill: async (candidateId: string, payload: any) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { skills: true },
    });
    if (!candidate) throw new AppError(status.NOT_FOUND, 'প্রার্থী অ্যাকাউন্ট পাওয়া যায়নি।');

    const currentSkills: any[] = Array.isArray(candidate.skills) ? [...(candidate.skills as any[])] : [];
    const skillName = (payload.name || payload.title || '').trim();
    if (!skillName) throw new AppError(status.BAD_REQUEST, 'স্কিলের নাম দেওয়া আবশ্যক।');

    const skillItem = {
      id: payload.id || `sk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: skillName,
      proficiency: payload.proficiency || 'intermediate',
      category: payload.category || 'Technical',
      isUserConfirmed: true,
    };

    const existingIdx = currentSkills.findIndex(
      (s: any) => (typeof s === 'string' ? s.toLowerCase() === skillName.toLowerCase() : s.name?.toLowerCase() === skillName.toLowerCase())
    );

    if (existingIdx >= 0) {
      currentSkills[existingIdx] = { ...currentSkills[existingIdx], ...skillItem };
    } else {
      currentSkills.push(skillItem);
    }

    await prisma.candidate.update({
      where: { id: candidateId },
      data: { skills: currentSkills },
    });

    return currentSkills;
  },

  deleteSkill: async (candidateId: string, skillId: string) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { skills: true },
    });
    if (!candidate) throw new AppError(status.NOT_FOUND, 'প্রার্থী অ্যাকাউন্ট পাওয়া যায়নি।');

    const currentSkills: any[] = Array.isArray(candidate.skills) ? [...(candidate.skills as any[])] : [];
    const updatedSkills = currentSkills.filter(
      (s: any) => (typeof s === 'string' ? s !== skillId : (s.id !== skillId && s.name !== skillId))
    );

    await prisma.candidate.update({
      where: { id: candidateId },
      data: { skills: updatedSkills },
    });

    return updatedSkills;
  },

  // Experience CRUD
  getExperience: async (candidateId: string) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { experiences: true },
    });
    return Array.isArray(candidate?.experiences) ? (candidate?.experiences as any[]) : [];
  },

  addExperience: async (candidateId: string, payload: any) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { experiences: true },
    });
    if (!candidate) throw new AppError(status.NOT_FOUND, 'প্রার্থী অ্যাকাউন্ট পাওয়া যায়নি।');

    const currentExp: any[] = Array.isArray(candidate.experiences) ? [...(candidate.experiences as any[])] : [];
    const expItem = {
      id: payload.id || `exp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      designation: (payload.designation || '').trim(),
      organization: (payload.organization || '').trim(),
      startDate: payload.startDate || '',
      endDate: payload.isCurrent ? '' : (payload.endDate || ''),
      isCurrent: Boolean(payload.isCurrent),
      responsibilities: (payload.responsibilities || '').trim(),
    };

    currentExp.push(expItem);

    await prisma.candidate.update({
      where: { id: candidateId },
      data: { experiences: currentExp },
    });

    return currentExp;
  },

  deleteExperience: async (candidateId: string, expId: string) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { experiences: true },
    });
    if (!candidate) throw new AppError(status.NOT_FOUND, 'প্রার্থী অ্যাকাউন্ট পাওয়া যায়নি।');

    const currentExp: any[] = Array.isArray(candidate.experiences) ? [...(candidate.experiences as any[])] : [];
    const updatedExp = currentExp.filter((e: any) => e.id !== expId);

    await prisma.candidate.update({
      where: { id: candidateId },
      data: { experiences: updatedExp },
    });

    return updatedExp;
  },

  // Career Preferences
  getCareerPreferences: async (candidateId: string) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { careerPreferences: true },
    });
    return candidate?.careerPreferences || {};
  },

  updateCareerPreferences: async (candidateId: string, payload: any) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { careerPreferences: true },
    });
    if (!candidate) throw new AppError(status.NOT_FOUND, 'প্রার্থী অ্যাকাউন্ট পাওয়া যায়নি।');

    const updatedPrefs = {
      ...(typeof candidate.careerPreferences === 'object' && candidate.careerPreferences !== null ? candidate.careerPreferences : {}),
      ...payload,
    };

    await prisma.candidate.update({
      where: { id: candidateId },
      data: { careerPreferences: updatedPrefs },
    });

    return updatedPrefs;
  },

  // Job Recommendations
  getRecommendations: async (candidateId: string, query: any) => {
    const limit = Math.max(1, Math.min(100, Number(query?.limit) || 20));

    const [candidate, jobs, matchingConfig] = await Promise.all([
      prisma.candidate.findUnique({
        where: { id: candidateId },
        include: { educations: true, documents: true },
      }),
      prisma.jobCircular.findMany({
        where: { status: 'PUBLISHED', deletedAt: null },
        include: { category: true },
        take: 120,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.matchingConfig.findUnique({ where: { id: 'global' } }).catch(() => null),
    ]);

    const rawMinScore = query?.minScore !== undefined && query?.minScore !== ''
      ? Number(query.minScore)
      : Number(matchingConfig?.minScore ?? 25);
    const minScore = Number.isFinite(rawMinScore) ? rawMinScore : 25;

    const cfgEdu = Math.max(0, Number(matchingConfig?.educationWeight ?? 40));
    const cfgSkills = Math.max(0, Number(matchingConfig?.skillsWeight ?? 30));
    const cfgDistrict = Math.max(0, Number(matchingConfig?.districtWeight ?? 15));
    const cfgAge = Math.max(0, Number(matchingConfig?.ageWeight ?? 15));
    const totalCfgWeight = cfgEdu + cfgSkills + cfgDistrict + cfgAge || 100;
    const eduMax = (cfgEdu / totalCfgWeight) * 80;
    const skillsMax = (cfgSkills / totalCfgWeight) * 80;
    const locMax = (cfgDistrict / totalCfgWeight) * 80;
    const ageMax = (cfgAge / totalCfgWeight) * 80;

    if (!candidate) throw new AppError(status.NOT_FOUND, 'প্রার্থী অ্যাকাউন্ট পাওয়া যায়নি।');

    const userDistrict = (candidate.district || '').toLowerCase().trim();
    const userDivision = (candidate.division || '').toLowerCase().trim();
    const userEduList = (candidate.educations || []).map((e) =>
      `${e.level} ${e.examTitle} ${e.groupMajor || ''}`.toLowerCase()
    );
    const hasMbbs = userEduList.some((s) => /(mbbs|এমবিবিএস|bds|doctor|medical)/.test(s));
    const hasMasters = userEduList.some((s) => /(masters|msc|m\.sc|ma\b|mba|m\.com|মাস্টার্স|স্নাতকোত্তর)/.test(s));
    const hasGraduate = userEduList.some((s) =>
      /(honours|honors|bachelor|bsc|b\.sc|ba\b|bba|bcom|graduate|স্নাতক|ডিগ্রি|mbbs)/.test(s)
    );
    const hasDiploma = userEduList.some((s) => /(diploma|ডিপ্লোমা)/.test(s));
    const hasHsc = userEduList.some((s) => /(hsc|এইচএসসি|আলিম|diploma|ডিপ্লোমা)/.test(s));
    const hasSsc = userEduList.some((s) => /(ssc|এসএসসি|দাখিল)/.test(s));

    const calcAgeYearsAt = (dobInput: any, refInput: any): { years: number; months: number; days: number } | null => {
      if (!dobInput) return null;
      const bnDigits = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];
      let rawDob = String(dobInput).trim();
      bnDigits.forEach((d, idx) => {
        rawDob = rawDob.split(d).join(String(idx));
      });
      const dmyMatch = rawDob.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
      if (dmyMatch) {
        rawDob = `${dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`;
      }
      const dob = new Date(rawDob);
      if (isNaN(dob.getTime())) return null;
      const ref = refInput && !isNaN(Date.parse(String(refInput))) ? new Date(String(refInput)) : new Date();
      let years = ref.getFullYear() - dob.getFullYear();
      let months = ref.getMonth() - dob.getMonth();
      let days = ref.getDate() - dob.getDate();
      if (days < 0) {
        months -= 1;
        days += new Date(ref.getFullYear(), ref.getMonth(), 0).getDate();
      }
      if (months < 0) {
        years -= 1;
        months += 12;
      }
      return { years, months, days };
    };

    const quotaStr = `${(candidate as any).quota || ''} ${(candidate as any).adminNote || ''}`.toLowerCase();
    const hasQuotaAgeRelax =
      /(freedom|মুক্তিযোদ্ধা|disabled|প্রতিবন্ধী|handicapped|physical|special|autism|ethnic|ক্ষুদ্র|নৃগোষ্ঠী|tribal)/.test(quotaStr) ||
      Boolean((candidate as any).quotaCertificateUrl);

    const candidateSkills: string[] = (Array.isArray(candidate.skills) ? (candidate.skills as any[]) : [])
      .map((s) => (typeof s === 'string' ? s : s.name || '').toLowerCase().trim())
      .filter(Boolean);
    const candidateExperiences: any[] = Array.isArray((candidate as any).experiences)
      ? ((candidate as any).experiences as any[])
      : [];
    const careerPrefsObj = (candidate.careerPreferences as any) || {};
    const prefCategories: string[] = Array.isArray(careerPrefsObj.preferredCategories || careerPrefsObj.categories)
      ? (careerPrefsObj.preferredCategories || careerPrefsObj.categories).map((c: any) => String(c).toLowerCase())
      : [];
    const prefDistricts: string[] = Array.isArray(careerPrefsObj.preferredDistricts)
      ? careerPrefsObj.preferredDistricts.map((d: any) => String(d).toLowerCase().trim()).filter(Boolean)
      : [];
    const prefJobTitles: string[] = Array.isArray(careerPrefsObj.preferredJobTitles)
      ? careerPrefsObj.preferredJobTitles.map((t: any) => String(t).toLowerCase().trim()).filter(Boolean)
      : [];
    const feedbackMap: Record<string, string> =
      careerPrefsObj.recommendationFeedback && typeof careerPrefsObj.recommendationFeedback === 'object'
        ? careerPrefsObj.recommendationFeedback
        : {};

    const isGibberishOrTest = (rawTitle?: string | null, rawOrg?: string | null): boolean => {
      const t = String(rawTitle || '').trim().toLowerCase();
      const o = String(rawOrg || '').trim().toLowerCase();
      if (!t || t.length < 4) return true;
      if (/^(test|demo|sample|dummy|asdf|qwer|sdf|zxcv|xyz|abc|aaa|123)+/i.test(t)) return true;
      const isLatinOnlyNoVowels =
        /^[a-z0-9\s._-]+$/.test(t) &&
        !/[aeiou]/.test(t) &&
        t.replace(/[^a-z]/g, '').length >= 3;
      const orgIsLatinNoVowels =
        o.length > 0 &&
        /^[a-z0-9\s._-]+$/.test(o) &&
        !/[aeiou]/.test(o) &&
        o.replace(/[^a-z]/g, '').length >= 3;
      return isLatinOnlyNoVowels || orgIsLatinNoVowels;
    };

    const nowMs = Date.now();
    const savedRows = await prisma.savedJob.findMany({
      where: { candidateId },
      select: { jobId: true },
    });
    const savedSet = new Set(savedRows.map((s) => s.jobId));
    const candidateDob = (candidate as any).dob || (candidate as any).dateOfBirth;
    const scoredJobs = jobs
      .map((job: any) => {
        if (feedbackMap[job.id] === 'HIDDEN') {
          return null;
        }

        // Filter out non-job result/routine/admit-card/appointment notices
        const titleCheck = `${job.titleBn || ''} ${job.title || ''}`.toLowerCase();
        if (
          /(নিয়োগ পরীক্ষার ফলাফল|পরীক্ষার ফলাফল|চূড়ান্ত ফলাফল|ফলাফল প্রকাশ|মৌখিক পরীক্ষার সময়সূচি|সময়সূচি|অ্যাডমিট কার্ড|নিয়োগপত্র|প্রশিক্ষণ মনোনয়ন|training course|exam result|appointment letter)/.test(
            titleCheck
          )
        ) {
          return null;
        }

        // Skip expired jobs
        if (job.deadline && /^\d{4}-\d{2}-\d{2}/.test(String(job.deadline))) {
          const dl = Date.parse(`${String(job.deadline).slice(0, 10)}T23:59:59+06:00`);
          if (!isNaN(dl) && dl < nowMs) return null;
        }

        const jobEligibility = (job.eligibility as any) || {};
        const jobInstr = (job.instructions as any) || {};
        const catSlugLower = String(job.category?.slug || '').toLowerCase();
        const catIdLower = String(job.category?.id || job.categoryId || '').toLowerCase();
        const subChanLower = String(jobInstr.submissionChannel || jobEligibility.submissionChannel || '').toLowerCase();
        const isPrivateJob =
          String(jobEligibility.jobType || jobInstr.jobType || '').toUpperCase() === 'PRIVATE' ||
          ['private', 'private-jobs', 'cat-private', 'it', 'cat-it', 'ngo', 'ngo-jobs', 'cat-ngo'].includes(catSlugLower) ||
          ['private', 'private-jobs', 'cat-private', 'it', 'cat-it', 'ngo', 'ngo-jobs', 'cat-ngo'].includes(catIdLower) ||
          ['external', 'assisted', 'email'].includes(subChanLower) ||
          Boolean(jobInstr.externalApplyUrl || jobEligibility.externalApplyUrl) ||
          /bdjobs\.com/i.test(String(job.sourceUrl || ''));
        const { minAge, maxAge: maxAllowed, isDepartmental, isSpecialQuota } = getCandidateAgeBounds(
          candidate as any,
          jobEligibility
        );
        const ageRef = jobEligibility.ageCalculationDate || job.deadline;
        const ageObj = calcAgeYearsAt(candidateDob, ageRef);

        if (ageObj) {
          const tooYoung = ageObj.years < minAge;
          const tooOld =
            ageObj.years > maxAllowed ||
            (!isSpecialQuota && !isDepartmental && ageObj.years === maxAllowed && (ageObj.months > 0 || ageObj.days > 0));
          if (tooYoung || tooOld) return null;
        }

        // Strict district quota check (PRIVATE jobs default to all districts unless eligibleDistricts is explicitly set)
        const rawJobDistrict = String(
          jobEligibility.eligibleDistricts ||
          (isPrivateJob ? 'সকল জেলা' : (jobEligibility.districts || jobEligibility.district || 'সকল জেলা'))
        ).trim();
        const jobDistricts = rawJobDistrict.toLowerCase();
        const isAllDistricts = !jobDistricts || jobDistricts.includes('সকল') || jobDistricts.includes('সব') || jobDistricts.includes('সমগ্র') || jobDistricts.includes('all');
        if (!isAllDistricts && userDistrict && !jobDistricts.includes(userDistrict)) {
          return null;
        }

        // Per-position eligibility evaluation so SSC/HSC candidates aren't matched to Graduation-only posts
        const positionsArr = Array.isArray(job.positions) ? (job.positions as any[]) : [];
        const evaluatedPositions = positionsArr.map((p, idx) => {
          const evalRes = evaluatePositionEligibility(candidate as any, job, idx, { requireProfileFields: false });
          return {
            positionIndex: idx,
            title: p?.title || p?.name || evalRes.title,
            grade: p?.grade || p?.salaryGrade || '',
            salary: p?.salary || '',
            minEducation: p?.minEducation || evalRes.minEducation,
            minAge: evalRes.minAge,
            maxAge: evalRes.maxAge,
            govtFee: Number(p?.govtFee ?? job.officialFee ?? 0),
            serviceCharge: Number(p?.serviceCharge ?? p?.serviceFee ?? job.serviceFee ?? 50),
            eligible: evalRes.eligible,
            reasons: evalRes.reasons,
          };
        });
        const eligiblePositions = evaluatedPositions.filter((p) => p.eligible);

        if (positionsArr.length > 0 && eligiblePositions.length === 0) {
          return null;
        }
        if (positionsArr.length === 0) {
          const singleEval = evaluatePositionEligibility(candidate as any, job, 0, { requireProfileFields: false });
          if (!singleEval.eligible) return null;
        }

        const positionsEdu = (eligiblePositions.length > 0 ? eligiblePositions : positionsArr)
          .map((p) => p?.minEducation || '')
          .filter(Boolean)
          .join(' ');
        const rawEligEdu = String(jobEligibility.minEducation || jobEligibility.education || '').trim();
        const reqEdu = `${eligiblePositions.length > 0 ? positionsEdu : (!rawEligEdu || /বিজ্ঞপ্তি|যেকোনো/.test(rawEligEdu) ? positionsEdu : rawEligEdu)}`.toLowerCase();
        const catSlug = String(job.category?.slug || 'govt').toLowerCase();
        const catLabel = job.category?.titleBn || 'সরকারি চাকরি';
        const jobBlob = `${job.title} ${job.titleBn || ''} ${job.organization} ${catSlug} ${catLabel} ${JSON.stringify(positionsArr)} ${JSON.stringify(jobEligibility)}`.toLowerCase();

        let eduEligible = true;
        if (positionsArr.length === 0 && userEduList.length > 0 && reqEdu && !reqEdu.includes('বিজ্ঞপ্তি অনুযায়ী') && !reqEdu.includes('যেকোনো')) {
          if (/(mbbs|এমবিবিএস|bds|medical)/.test(reqEdu)) eduEligible = hasMbbs;
          else if (/(মাস্টার্স|স্নাতকোত্তর|masters|msc|mba)/.test(reqEdu)) eduEligible = hasMasters;
          else if (/(স্নাতক|ডিগ্রি|honours|বিএসসি|bachelor|bsc|bba|graduate)/.test(reqEdu)) eduEligible = hasGraduate || hasMasters;
          else if (/(ডিপ্লোমা|diploma)/.test(reqEdu)) eduEligible = hasDiploma || hasGraduate || hasMasters;
          else if (/(hsc|এইচএসসি|উচ্চ মাধ্যমিক|আলিম)/.test(reqEdu)) eduEligible = hasHsc || hasDiploma || hasGraduate || hasMasters;
          else if (/(ssc|এসএসসি|মাধ্যমিক|দাখিল)/.test(reqEdu)) eduEligible = hasSsc || hasHsc || hasDiploma || hasGraduate || hasMasters;
        } else if (positionsArr.length === 0 && userEduList.length > 0 && /(mbbs|এমবিবিএস|মেডিকেল অফিসার|চিকিৎসক)/.test(titleCheck)) {
          eduEligible = hasMbbs;
        }
        if (!eduEligible) return null;

        const placeholderPenalty = isGibberishOrTest(job.titleBn || job.title, job.organization);
        const hasRealDetails = Boolean(
          !placeholderPenalty &&
          (job.officialPdfUrl || job.sourceUrl || positionsArr.some((p) => p?.title || p?.name))
        );

        let score = 20;
        const reasons: string[] = [];
        const gaps: string[] = [];
        let skillMatched = false;
        let eduMatched = false;
        let locationMatched = false;

        // 1. Age score (dynamic from MatchingConfig.ageWeight)
        if (ageObj) {
          score += ageMax;
          reasons.push(`বয়সসীমা (${minAge}-${maxAllowed} বছর) পূরণ হয়েছে`);
        } else {
          score += ageMax * 0.33;
          gaps.push('জন্মতারিখ যুক্ত করলে বয়সের যোগ্যতা যাচাই হবে');
        }

        // 2. Education score (dynamic from MatchingConfig.educationWeight)
        let eduScore = 40;
        if (userEduList.length > 0 && eduEligible) {
          const isSpecificEdu = Boolean(reqEdu && !/বিজ্ঞপ্তি|যেকোনো/.test(reqEdu));
          score += isSpecificEdu ? eduMax : eduMax * 0.72;
          eduScore = isSpecificEdu ? 100 : 80;
          eduMatched = true;
          reasons.push('শিক্ষাগত যোগ্যতা মিলেছে');
        } else {
          score += eduMax * 0.32;
          gaps.push('প্রোফাইলে শিক্ষাগত যোগ্যতা যুক্ত করুন');
        }

        // 3. Location score (dynamic from MatchingConfig.districtWeight)
        const targetDistricts = Array.from(new Set([userDistrict, ...prefDistricts].filter(Boolean)));
        const exactLocationHit = targetDistricts.some(
          (dist) =>
            (!isAllDistricts && jobDistricts.includes(dist)) ||
            String(job.organization || '').toLowerCase().includes(dist) ||
            titleCheck.includes(dist)
        );
        const divisionHit = Boolean(userDivision && jobBlob.includes(userDivision));
        let locScore = 60;
        if (exactLocationHit || divisionHit) {
          score += locMax;
          locScore = 100;
          locationMatched = true;
          reasons.push(`পছন্দের লোকেশন (${candidate.district || prefDistricts[0] || candidate.division}) মিলেছে`);
        } else if (isAllDistricts) {
          score += locMax * 0.67;
          locScore = 80;
          reasons.push('সকল জেলার প্রার্থী আবেদন করতে পারবেন');
        }

        // 4. Skills & Preferred Job Title score (dynamic from MatchingConfig.skillsWeight)
        const allSkillTerms = Array.from(new Set([...candidateSkills, ...prefJobTitles]));
        const matchedSkills = allSkillTerms.filter((sk) => sk.length >= 2 && jobBlob.includes(sk));
        let skillsScore = 0;
        if (matchedSkills.length > 0 && skillsMax > 0) {
          const pts = Math.min(skillsMax, skillsMax * (0.52 + matchedSkills.length * 0.24));
          score += pts;
          skillsScore = Math.min(100, Math.round((pts / skillsMax) * 100));
          skillMatched = true;
          reasons.push(`দক্ষতা/পদবী মিলেছে: ${matchedSkills.slice(0, 3).join(', ')}`);
        } else if (allSkillTerms.length === 0) {
          gaps.push('প্রোফাইলে স্কিল যোগ করলে স্কিল-ভিত্তিক ম্যাচ পাবেন');
        }

        // 5. Category Preference score (up to 10)
        const catMatched =
          prefCategories.length > 0 &&
          prefCategories.some((c) => catSlug.includes(c) || catLabel.toLowerCase().includes(c) || jobBlob.includes(c));
        let catScore = 50;
        if (catMatched) {
          score += 10;
          catScore = 100;
          reasons.push('পছন্দের ক্যাটাগরির সাথে মিলেছে');
        }

        // 6. Experience score (up to 10)
        let expScore = 40;
        if (candidateExperiences.length > 0) {
          const expHit = candidateExperiences.some((ex) => {
            const k = String(ex?.designation || ex?.role || ex?.organization || '').toLowerCase().trim();
            return k.length >= 3 && jobBlob.includes(k);
          });
          score += expHit ? 10 : 5;
          expScore = expHit ? 100 : 65;
          if (expHit) reasons.push('কাজের অভিজ্ঞতার সাথে সামঞ্জস্যপূর্ণ');
        }

        // 7. Real circular quality vs placeholder/test penalty & user feedback
        if (placeholderPenalty) {
          score -= 40;
          gaps.push('সার্কুলারের তথ্য অসম্পূর্ণ / টেস্ট এন্ট্রি');
        } else if (hasRealDetails) {
          score += 5;
        }
        if (feedbackMap[job.id] === 'RELEVANT') score += 6;
        if (feedbackMap[job.id] === 'NOT_RELEVANT') score -= 15;

        if (reasons.length === 0) {
          reasons.push('চলমান প্রকাশিত বিজ্ঞপ্তি');
        }

        const firstPos = positionsArr[0] || {};
        const overallScore = Math.max(0, Math.min(100, Math.round(score)));
        const eligibilityStatus = !candidateDob || userEduList.length === 0
          ? 'NEEDS_MORE_INFORMATION'
          : 'MEETS_VERIFIED_REQUIREMENTS';

        const diffMs = job.deadline ? new Date(job.deadline).getTime() - nowMs : 0;
        const daysRemaining = job.deadline ? Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24))) : 30;
        const deadlineStr = job.deadline ? new Date(job.deadline).toISOString().split('T')[0] : '২০২৬-১২-৩১';

        const displayBand =
          overallScore >= 90 ? 'EXCELLENT' : overallScore >= 75 ? 'STRONG' : overallScore >= 60 ? 'GOOD' : 'FAIR';
        const displayBandBn =
          overallScore >= 90 ? 'উৎকৃষ্ট' : overallScore >= 75 ? 'উপযুক্ত' : overallScore >= 60 ? 'ভালো' : 'আংশিক';
        const displayBandColor =
          overallScore >= 90
            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
            : overallScore >= 75
            ? 'bg-blue-50 text-blue-700 border-blue-200'
            : overallScore >= 60
            ? 'bg-amber-50 text-amber-700 border-amber-200'
            : 'bg-slate-100 text-slate-700 border-slate-200';

        const sanitizeRecGrade = (val: unknown) => {
          const s = String(val || '').trim();
          return !s || /\?{2,}/.test(s) ? 'সরকারি গ্রেড' : s;
        };
        const resolvedGrade = sanitizeRecGrade(firstPos.grade || firstPos.salaryGrade || jobEligibility.grade);
        const officialFeeNum = Number(job.officialFee || 0);
        const serviceFeeNum = Number(job.serviceFee || 50);
        const resolvedFeeRange = String(
          jobInstr.feeRange || (officialFeeNum > 0 ? `৳${officialFeeNum}` : 'বিনামূল্যে / বিজ্ঞপ্তি অনুযায়ী')
        );
        const resolvedJobLocation = String(
          jobEligibility.jobLocation || jobInstr.jobLocation || jobEligibility.districts || 'বাংলাদেশ'
        );

        const flatJob = {
          ...job,
          id: job.id,
          slug: job.slug,
          title: job.titleBn || job.title,
          organization: job.organization,
          category: catSlug,
          categoryLabel: catLabel,
          jobType: isPrivateJob ? 'PRIVATE' : 'GOVERNMENT',
          jobLocation: resolvedJobLocation,
          eligibleDistricts: rawJobDistrict || 'সকল জেলা',
          districts: rawJobDistrict || 'সকল জেলা',
          submissionChannel: jobInstr.submissionChannel || jobEligibility.submissionChannel || (isPrivateJob ? 'external' : 'teletalk'),
          externalApplyUrl: jobInstr.externalApplyUrl || jobEligibility.externalApplyUrl || job.sourceUrl || '',
          experience: jobInstr.experience || jobEligibility.experience || '',
          deadline: deadlineStr,
          daysRemaining,
          officialFee: officialFeeNum,
          govtFee: officialFeeNum,
          serviceFee: serviceFeeNum,
          serviceCharge: serviceFeeNum,
          feeRange: resolvedFeeRange,
          vacancy: job.totalPositions,
          totalPosts: job.totalPositions,
          grade: resolvedGrade,
          salaryGrade: resolvedGrade,
          positions: positionsArr,
          minAge,
          maxAge: maxAllowed,
          ageLimitBadgeBn: isDepartmental
            ? `বিভাগীয় কোটা: ${minAge}-${maxAllowed} বছর`
            : `বয়সসীমা: ${minAge}-${maxAllowed} বছর`,
          isDepartmentalQuota: isDepartmental,
          eligiblePositions,
          isPartiallyEligible: positionsArr.length > 0 && eligiblePositions.length < positionsArr.length,
          totalPositionsCount: positionsArr.length,
          matchScore: overallScore,
          matchReasons: reasons,
          skillMatched,
          eduMatched,
          locationMatched,
          isPlaceholder: placeholderPenalty,
        };

        return {
          ...flatJob,
          job: flatJob,
          isSaved: savedSet.has(job.id),
          recommendationBadgeBn: displayBandBn,
          eligiblePositions,
          minAge,
          maxAge: maxAllowed,
          ageLimitBadgeBn: flatJob.ageLimitBadgeBn,
          match: {
            jobId: job.id,
            candidateId,
            overallScore,
            displayBand,
            displayBandBn,
            displayBandColor,
            minAge,
            maxAge: maxAllowed,
            ageLimitBadgeBn: flatJob.ageLimitBadgeBn,
            eligiblePositions,
            eligibilityStatus,
            eligibilityLabelBn:
              eligibilityStatus === 'MEETS_VERIFIED_REQUIREMENTS'
                ? 'সকল প্রাথমিক শর্ত পূরণ হয়েছে'
                : 'আরও প্রোফাইল তথ্য প্রয়োজন',
            eligibilityBadgeColor:
              eligibilityStatus === 'MEETS_VERIFIED_REQUIREMENTS'
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : 'bg-amber-50 text-amber-700 border-amber-200',
            breakdown: {
              education: { effectiveWeight: 25, score: eduScore, detailsBn: rawEligEdu || positionsEdu || 'বিজ্ঞপ্তি অনুযায়ী' },
              skills: {
                effectiveWeight: 25,
                score: skillsScore,
                detailsBn: matchedSkills.length > 0 ? `মিলেছে: ${matchedSkills.slice(0, 3).join(', ')}` : 'দক্ষতার সরাসরি ম্যাচ পাওয়া যায়নি',
              },
              experience: {
                effectiveWeight: 10,
                score: expScore,
                detailsBn: candidateExperiences.length > 0 ? `${candidateExperiences.length}টি অভিজ্ঞতা বিবেচিত` : 'ফ্রেশার / অভিজ্ঞতা যুক্ত নেই',
              },
              location: { effectiveWeight: 15, score: locScore, detailsBn: rawJobDistrict || 'সকল জেলা' },
              category: { effectiveWeight: 10, score: catScore, detailsBn: catLabel },
              salary: { effectiveWeight: 15, score: 80, detailsBn: firstPos.salary || 'জাতীয় বেতন স্কেল অনুযায়ী' },
              employmentType: { effectiveWeight: 0, score: 100, detailsBn: 'পূর্ণকালীন' },
              organizationType: { effectiveWeight: 0, score: 100, detailsBn: catLabel },
            },
            matchReasonsBn: reasons,
            qualificationGapsBn: gaps,
            missingProfileFields: [],
            scoringVersion: 'v2.1-smart',
            calculatedAt: new Date().toISOString(),
          },
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const filtered = scoredJobs
      .filter((j) => j.match.overallScore >= minScore)
      .sort((a, b) => {
        if (a.isPlaceholder !== b.isPlaceholder) return a.isPlaceholder ? 1 : -1;
        if (b.match.overallScore !== a.match.overallScore) {
          return b.match.overallScore - a.match.overallScore;
        }
        return new Date(b.job.createdAt).getTime() - new Date(a.job.createdAt).getTime();
      });

    const profileCompleteness = computeProfileCompleteness(candidate as any);

    return {
      candidateId,
      generatedAt: new Date().toISOString(),
      profileCompleteness,
      totalEligibleMatches: filtered.length,
      excellentMatchesCount: filtered.filter((j) => j.match.overallScore >= 90).length,
      strongMatchesCount: filtered.filter((j) => j.match.overallScore >= 75 && j.match.overallScore < 90).length,
      recommendations: filtered.slice(0, limit),
      bestMatches: filtered.slice(0, Math.min(12, limit)),
      skillsMatches: filtered.filter((j) => j.skillMatched).slice(0, limit),
      educationMatches: filtered.filter((j) => j.eduMatched).slice(0, limit),
      locationMatches: filtered.filter((j) => j.locationMatched).slice(0, limit),
      closingSoonMatches: filtered.filter((j) => j.job.daysRemaining >= 0 && j.job.daysRemaining <= 7).slice(0, limit),
      recentlyPublishedMatches: [...filtered]
        .sort((a, b) => new Date(b.job.createdAt).getTime() - new Date(a.job.createdAt).getTime())
        .slice(0, Math.min(12, limit)),
    };
  },

  saveRecommendationFeedback: async (
    candidateId: string,
    payload: { jobId: string; action: 'RELEVANT' | 'NOT_RELEVANT' | 'HIDDEN' | 'ALREADY_APPLIED' | 'NOT_INTERESTED' }
  ) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { careerPreferences: true },
    });
    if (!candidate) throw new AppError(status.NOT_FOUND, 'প্রার্থী অ্যাকাউন্ট পাওয়া যায়নি।');
    const existingPrefs =
      candidate.careerPreferences && typeof candidate.careerPreferences === 'object'
        ? (candidate.careerPreferences as Record<string, any>)
        : {};
    const existingFeedback =
      existingPrefs.recommendationFeedback && typeof existingPrefs.recommendationFeedback === 'object'
        ? existingPrefs.recommendationFeedback
        : {};
    await prisma.candidate.update({
      where: { id: candidateId },
      data: {
        careerPreferences: {
          ...existingPrefs,
          recommendationFeedback: {
            ...existingFeedback,
            [payload.jobId]: payload.action,
          },
        },
      },
    });
    return { success: true };
  },

  getJobReminders: async (candidateId: string) => {
    return await prisma.userJobReminder.findMany({
      where: { candidateId },
      include: {
        job: {
          select: {
            id: true,
            title: true,
            organization: true,
            deadline: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  },

  addJobReminder: async (candidateId: string, payload: { jobId: string; daysBefore?: number[] | number }) => {
    const alertDaysBefore = Array.isArray(payload.daysBefore) ? payload.daysBefore[0] : (payload.daysBefore || 1);
    const existing = await prisma.userJobReminder.findFirst({
      where: { candidateId, jobId: payload.jobId },
    });

    if (existing) {
      return existing;
    }

    return await prisma.userJobReminder.create({
      data: {
        candidateId,
        jobId: payload.jobId,
        alertDaysBefore: Number(alertDaysBefore),
      },
    });
  },

  deleteJobReminder: async (candidateId: string, jobId: string) => {
    await prisma.userJobReminder.deleteMany({
      where: { candidateId, jobId },
    });
    return { success: true };
  },

  getAlertPreferences: async (candidateId: string) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { careerPreferences: true, district: true },
    });

    const prefs = (candidate?.careerPreferences as any)?.alerts || {
      categories: ['সরকারি চাকরি', 'ব্যাংক ও আর্থিক'],
      districts: [candidate?.district || 'ঢাকা'],
      district: candidate?.district || 'ঢাকা',
      whatsappAlert: true,
      smsAlert: false,
      emailAlert: true,
      frequency: 'daily',
    };

    return prefs;
  },

  saveAlertPreferences: async (candidateId: string, payload: any) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { careerPreferences: true },
    });

    const { sendTestAlert: shouldSendTest, ...cleanPayload } = payload || {};
    const existingPrefs = (candidate?.careerPreferences as any) || {};
    const updatedPrefs = {
      ...existingPrefs,
      alerts: cleanPayload,
    };

    await prisma.candidate.update({
      where: { id: candidateId },
      data: { careerPreferences: updatedPrefs },
    });

    if (shouldSendTest) {
      await candidateService.sendTestAlert(candidateId, {
        channel: cleanPayload.emailAlert ? 'email' : cleanPayload.smsAlert ? 'sms' : 'in_app',
      });
    }

    return cleanPayload;
  },

  sendTestAlert: async (candidateId: string, payload: any) => {
    const channel = payload?.channel || 'in_app';
    const notifId = `NOTIF-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { email: true, name: true, careerPreferences: true },
    });

    const notif = await prisma.notificationItem.create({
      data: {
        id: notifId,
        candidateId,
        title: 'টেস্ট ডেডলাইন অ্যালার্ট সক্রিয়',
        message: `হ্যালো ${candidate?.name || 'প্রার্থী'}, আপনার ${channel.toUpperCase()} জব অ্যালার্ট সিস্টেম সঠিকভাবে কাজ করছে।`,
        type: 'info',
        actionUrl: '/dashboard/alerts',
      },
    });

    const alertPrefs = (candidate?.careerPreferences as any)?.alerts || {};
    const shouldSendEmail = Boolean(candidate?.email && (channel === 'email' || alertPrefs.emailAlert === true));
    let emailSent = false;
    if (shouldSendEmail && candidate?.email) {
      emailSent = await sendEmailSafely({
        to: candidate.email,
        subject: 'টেস্ট জব অ্যালার্ট — চাকরি সেবা',
        html: `<p>প্রিয় ${candidate.name || 'প্রার্থী'},</p><p>আপনার <strong>চাকরি সেবা</strong> ইমেইল জব অ্যালার্ট সিস্টেম সঠিকভাবে সক্রিয় রয়েছে। আপনার যোগ্যতা ও পছন্দের জেলা অনুযায়ী নতুন সার্কুলার প্রকাশিত হলে এই ইমেইলে তাৎক্ষণিক অ্যালার্ট পাবেন।</p>`,
      });
    }

    await prisma.notificationDelivery.create({
      data: {
        channel: shouldSendEmail ? 'email' : channel,
        recipient: candidate?.email || candidateId,
        title: notif.title,
        message: notif.message,
        status: shouldSendEmail ? (emailSent ? 'sent' : 'queued') : 'delivered',
      },
    });

    return { ...notif, emailSent };
  },

  importResumePdf: async (candidateId: string, fileBuffer: Buffer, filename?: string) => {
    // 1. Parse using Gemini Multimodal OCR
    const parsed = await geminiUtils.parseResumeFromPdfBuffer(fileBuffer);

    // 2. Save original resume in document vault (R2 first, fallback to local disk if R2 unavailable)
    let savedDocUrl: string | undefined;
    try {
      const docFilename = `${candidateId}_resume_${Date.now()}.pdf`;
      const r2Url = await uploadBufferToR2IfConfigured(
        fileBuffer,
        `candidate-documents/${docFilename}`,
        'application/pdf',
      );
      if (!r2Url) {
        const uploadDir = env.CHAKRI_UPLOAD_DIR;
        const docPath = path.join(uploadDir, 'candidate-documents', docFilename);
        fs.mkdirSync(path.dirname(docPath), { recursive: true });
        fs.writeFileSync(docPath, fileBuffer);
      }

      savedDocUrl = `/api/uploads/candidate-documents/${docFilename}`;
      await prisma.candidateDocument.create({
        data: {
          candidateId,
          type: DocumentType.OTHER,
          slotType: 'resume',
          category: 'resume',
          title: filename ? `অফিসিয়াল সিভি (${filename})` : 'অফিসিয়াল রিজিউমে / সিভি (PDF)',
          fileUrl: savedDocUrl,
          fileSize: fileBuffer.length,
          mimeType: 'application/pdf',
          isVerified: false,
        },
      });
    } catch (docErr) {
      console.warn('[importResumePdf] Failed to auto-save to document vault:', docErr);
    }

    return {
      parsed,
      documentUrl: savedDocUrl,
    };
  },

  getReferralInfo: async (candidateId: string) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { id: true, username: true, careerPreferences: true },
    });
    if (!candidate) throw new AppError(status.NOT_FOUND, 'প্রার্থী অ্যাকাউন্ট খুঁজে পাওয়া যায়নি।');

    const prefs = (candidate.careerPreferences as Record<string, any>) || {};
    const existingRef = (prefs.referral as Record<string, any>) || {};
    const referralCode =
      existingRef.code ||
      `CS-${String(candidate.username || candidate.id.slice(-6)).replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 8)}`;

    if (!existingRef.code) {
      await prisma.candidate
        .update({
          where: { id: candidateId },
          data: {
            careerPreferences: {
              ...prefs,
              referral: { ...existingRef, code: referralCode },
            },
          },
        })
        .catch(() => {});
    }

    const referrals = Array.isArray(existingRef.referrals) ? existingRef.referrals : [];
    const totalEarned = Number(existingRef.totalEarned || 0);

    return {
      referralCode,
      bonusPerReferral: 25,
      totalReferred: referrals.length,
      totalEarned,
      referredBy: existingRef.referredBy || null,
      referrals,
    };
  },

  applyReferralCode: async (candidateId: string, rawCode: string) => {
    const code = String(rawCode || '').trim().toUpperCase();
    if (!code) throw new AppError(status.BAD_REQUEST, 'রেফারেল কোড প্রদান করুন।');

    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { id: true, name: true, username: true, careerPreferences: true },
    });
    if (!candidate) throw new AppError(status.NOT_FOUND, 'প্রার্থী অ্যাকাউন্ট খুঁজে পাওয়া যায়নি।');

    const myPrefs = (candidate.careerPreferences as Record<string, any>) || {};
    const myRef = (myPrefs.referral as Record<string, any>) || {};
    if (myRef.referredBy) {
      throw new AppError(status.CONFLICT, 'আপনি ইতিমধ্যে একটি রেফারেল কোড ব্যবহার করেছেন।');
    }

    const allCandidates = await prisma.candidate.findMany({
      where: { id: { not: candidateId }, status: 'ACTIVE' },
      select: { id: true, name: true, username: true, careerPreferences: true },
      take: 2000,
    });
    const referrer = allCandidates.find((c) => {
      const cRefCode = (c.careerPreferences as any)?.referral?.code;
      const fallbackCode = `CS-${String(c.username || c.id.slice(-6)).replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 8)}`;
      return String(cRefCode || fallbackCode).toUpperCase() === code;
    });

    if (!referrer) {
      throw new AppError(status.NOT_FOUND, 'বৈধ রেফারেল কোড খুঁজে পাওয়া যায়নি।');
    }

    const bonusAmount = 25;
    await prisma.$transaction(async (tx) => {
      // Credit candidate
      await tx.candidate.update({
        where: { id: candidateId },
        data: {
          walletBalance: { increment: bonusAmount },
          careerPreferences: {
            ...myPrefs,
            referral: { ...myRef, referredBy: referrer.id, referredCode: code, appliedAt: new Date().toISOString() },
          },
        },
      });
      await tx.walletTransaction.create({
        data: {
          id: `TRX-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
          candidateId,
          amount: bonusAmount,
          type: TransactionType.CASHBACK,
          method: 'referral',
          trxId: `REF-JOIN-${candidateId.slice(-6)}-${Date.now()}`,
          status: TransactionStatus.COMPLETED,
          description: `রেফারেল কোড (${code}) ব্যবহারে ৳${bonusAmount} বোনাস`,
        },
      });

      // Credit referrer
      const refPrefs = (referrer.careerPreferences as Record<string, any>) || {};
      const refObj = (refPrefs.referral as Record<string, any>) || {};
      const prevRefs = Array.isArray(refObj.referrals) ? refObj.referrals : [];
      await tx.candidate.update({
        where: { id: referrer.id },
        data: {
          walletBalance: { increment: bonusAmount },
          careerPreferences: {
            ...refPrefs,
            referral: {
              ...refObj,
              code,
              totalEarned: Number(refObj.totalEarned || 0) + bonusAmount,
              referrals: [
                ...prevRefs,
                { candidateId, name: candidate.name, bonus: bonusAmount, date: new Date().toISOString() },
              ],
            },
          },
        },
      });
      await tx.walletTransaction.create({
        data: {
          id: `TRX-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
          candidateId: referrer.id,
          amount: bonusAmount,
          type: TransactionType.CASHBACK,
          method: 'referral',
          trxId: `REF-BONUS-${referrer.id.slice(-6)}-${Date.now()}`,
          status: TransactionStatus.COMPLETED,
          description: `${candidate.name} আপনার রেফারেল কোড ব্যবহার করায় ৳${bonusAmount} বোনাস`,
        },
      });
    });

    return { success: true, bonusAmount, referredBy: referrer.name, code };
  },
};
