import crypto from 'crypto';
import status from 'http-status';
import path from 'path';
import fs from 'fs';
import { prisma } from '../../lib/prisma';
import { env } from '../../config/env';
import { DocumentType } from '../../../generated/prisma';
import { geminiUtils } from '../../utils/gemini';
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
    const mappedEducations = (safeProfile.educations || []).map((e: any) => ({
      ...e,
      degree: e.examTitle || '',
      boardOrUni: e.boardUniversity || '',
      roll: e.rollNumber || '',
      reg: e.regNumber || '',
      year: String(e.passingYear || ''),
      result: e.gpaCgpa ? String(e.gpaCgpa) : e.resultType || '',
      majorSubject: e.groupMajor || '',
      institutionName: e.institute || '',
    }));

    const toProtectedDocUrl = (raw?: string | null): string | null => {
      if (!raw) return null;
      const s = String(raw).trim();
      if (!s || /^\/api\/uploads\/candidate-documents\//.test(s)) return s || null;
      if (/r2\.dev|r2\.cloudflarestorage\.com|\/uploads\/candidate-documents\//i.test(s)) {
        const cleanBase = path.basename(s.split('?')[0]);
        return cleanBase ? `/api/uploads/candidate-documents/${cleanBase}` : s;
      }
      return s;
    };

    const photo = toProtectedDocUrl((safeProfile as any).photoUrl || (safeProfile as any).avatarUrl);
    const signature = toProtectedDocUrl((safeProfile as any).signatureUrl);

    return {
      ...safeProfile,
      photoUrl: photo,
      avatarUrl: photo,
      signatureUrl: signature,
      nidFrontUrl: toProtectedDocUrl((safeProfile as any).nidFrontUrl),
      nidBackUrl: toProtectedDocUrl((safeProfile as any).nidBackUrl),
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
      walletBalance: Number(safeProfile.walletBalance || 0),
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

    const incomingEdu = payload.education !== undefined ? payload.education : payload.educations;

    const updated = await prisma.$transaction(async (tx) => {
      // 1. Update Candidate table fields
      await tx.candidate.update({
        where: { id: candidateId },
        data: updateData,
      });

      // 2. Sync Education records if provided in payload
      if (Array.isArray(incomingEdu)) {
        const existingRecords = await tx.educationRecord.findMany({
          where: { candidateId },
          select: { id: true },
        });
        const existingIds = new Set(existingRecords.map((r) => r.id));
        const keepIds = new Set<string>();

        for (const item of incomingEdu) {
          if (!item) continue;

          const rawYear = String(item.year || item.passingYear || '2020').replace(/[^0-9]/g, '');
          const passingYear = parseInt(rawYear, 10) || 2020;

          let parsedGpa: number | null = null;
          if (typeof item.gpaCgpa === 'number') {
            parsedGpa = item.gpaCgpa;
          } else if (typeof item.result === 'string') {
            const numMatch = item.result.match(/[0-9]+(?:\.[0-9]+)?/);
            if (numMatch) parsedGpa = parseFloat(numMatch[0]);
          }

          const eduData = {
            level: String(item.level || 'SSC'),
            examTitle: String(item.degree || item.examTitle || 'ডিগ্রি'),
            groupMajor: item.majorSubject || item.groupMajor || null,
            boardUniversity: item.boardOrUni || item.boardUniversity || null,
            institute: item.institutionName || item.institute || null,
            rollNumber: item.roll ? String(item.roll) : (item.rollNumber ? String(item.rollNumber) : null),
            regNumber: item.reg ? String(item.reg) : (item.regNumber ? String(item.regNumber) : null),
            passingYear,
            resultType: typeof item.result === 'string' ? item.result : (item.resultType || null),
            gpaCgpa: parsedGpa,
            scale: typeof item.scale === 'number' ? item.scale : null,
          };

          const itemId = item.id && typeof item.id === 'string' ? item.id : null;
          if (itemId && existingIds.has(itemId)) {
            // Update existing record
            await tx.educationRecord.update({
              where: { id: itemId },
              data: eduData,
            });
            keepIds.add(itemId);
          } else {
            // Create new record
            const created = await tx.educationRecord.create({
              data: {
                ...eduData,
                candidateId,
              },
            });
            keepIds.add(created.id);
          }
        }

        // Remove records that were deleted by candidate
        const idsToDelete = existingRecords.map((r) => r.id).filter((id) => !keepIds.has(id));
        if (idsToDelete.length > 0) {
          await tx.educationRecord.deleteMany({
            where: { id: { in: idsToDelete }, candidateId },
          });
        }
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
    const mappedEducations = (safeProfile.educations || []).map((e: any) => ({
      ...e,
      degree: e.examTitle || '',
      boardOrUni: e.boardUniversity || '',
      roll: e.rollNumber || '',
      reg: e.regNumber || '',
      year: String(e.passingYear || ''),
      result: e.gpaCgpa ? String(e.gpaCgpa) : e.resultType || '',
      majorSubject: e.groupMajor || '',
      institutionName: e.institute || '',
    }));

    return {
      ...safeProfile,
      education: mappedEducations,
      educations: mappedEducations,
      skills: (safeProfile as any).skills || [],
      experiences: (safeProfile as any).experiences || [],
      documents: (safeProfile.documents || []).map((d: any) => ({
        ...d,
        dataUrl: d.fileUrl,
        type: d.slotType || (d.type === 'PHOTO_300x300' ? 'photo' : d.type === 'SIGNATURE_300x80' ? 'signature' : String(d.type).toLowerCase()),
      })),
      walletBalance: Number(safeProfile.walletBalance || 0),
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
    const minScore = Number(query?.minScore) || 25;

    const [candidate, jobs] = await Promise.all([
      prisma.candidate.findUnique({
        where: { id: candidateId },
        include: { educations: true },
      }),
      prisma.jobCircular.findMany({
        where: { status: 'PUBLISHED' },
        take: 120,
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    if (!candidate) throw new AppError(status.NOT_FOUND, 'প্রার্থী অ্যাকাউন্ট পাওয়া যায়নি।');

    const userDistrict = (candidate.district || '').toLowerCase().trim();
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
      .map((s) => (typeof s === 'string' ? s : s.name || '').toLowerCase())
      .filter(Boolean);
    const prefCategories: string[] = Array.isArray((candidate.careerPreferences as any)?.categories)
      ? (candidate.careerPreferences as any).categories.map((c: any) => String(c).toLowerCase())
      : [];

    const nowMs = Date.now();
    const scoredJobs = jobs
      .map((job) => {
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
        const parsedMinAge = Number(jobEligibility.minAge ?? (job as any).minAge ?? 18);
        const minAge = Number.isFinite(parsedMinAge) && parsedMinAge >= 18 ? parsedMinAge : 18;
        const parsedMaxAge = Number(jobEligibility.maxAge ?? (job as any).maxAge ?? 30);
        const baseMaxAge = Number.isFinite(parsedMaxAge) && parsedMaxAge >= 18 ? parsedMaxAge : 30;
        const maxAllowed = hasQuotaAgeRelax ? Math.max(baseMaxAge, 32) : baseMaxAge;
        const ageRef = jobEligibility.ageCalculationDate || job.deadline;
        const candidateDob = (candidate as any).dob || (candidate as any).dateOfBirth;
        const ageObj = calcAgeYearsAt(candidateDob, ageRef);

        if (ageObj) {
          const tooYoung = ageObj.years < minAge;
          const tooOld =
            ageObj.years > maxAllowed ||
            (!hasQuotaAgeRelax && ageObj.years === maxAllowed && (ageObj.months > 0 || ageObj.days > 0));
          if (tooYoung || tooOld) return null;
        } else if (minAge >= 18 && !candidateDob) {
          // Wait until user specifies DOB? Still require age>=18 only when DOB exists; allow explore if incomplete
        }

        // Strict district quota check
        const jobDistricts = String(jobEligibility.districts || jobEligibility.district || 'সকল জেলা').toLowerCase();
        const isAllDistricts = !jobDistricts || jobDistricts.includes('সকল') || jobDistricts.includes('সব') || jobDistricts.includes('all');
        if (!isAllDistricts && userDistrict && !jobDistricts.includes(userDistrict)) {
          return null;
        }

        // Strict education hierarchy check (checks jobEligibility + positions[].minEducation + title specialty)
        const positionsEdu = Array.isArray(job.positions)
          ? (job.positions as any[]).map((p) => p?.minEducation || '').filter(Boolean).join(' ')
          : '';
        const rawEligEdu = String(jobEligibility.minEducation || jobEligibility.education || '').trim();
        const reqEdu = `${!rawEligEdu || /বিজ্ঞপ্তি|যেকোনো/.test(rawEligEdu) ? positionsEdu : rawEligEdu}`.toLowerCase();
        const jobBlob = `${job.title} ${job.titleBn || ''} ${job.organization} ${JSON.stringify(job.positions || [])} ${JSON.stringify(jobEligibility)}`.toLowerCase();
        let eduEligible = true;
        if (userEduList.length > 0 && reqEdu && !reqEdu.includes('বিজ্ঞপ্তি অনুযায়ী') && !reqEdu.includes('যেকোনো')) {
          if (/(mbbs|এমবিবিএস|bds|medical)/.test(reqEdu)) eduEligible = hasMbbs;
          else if (/(মাস্টার্স|স্নাতকোত্তর|masters|msc|mba)/.test(reqEdu)) eduEligible = hasMasters;
          else if (/(স্নাতক|ডিগ্রি|honours|বিএসসি|bachelor|bsc|bba|graduate)/.test(reqEdu)) eduEligible = hasGraduate || hasMasters;
          else if (/(ডিপ্লোমা|diploma)/.test(reqEdu)) eduEligible = hasDiploma || hasGraduate || hasMasters;
          else if (/(hsc|এইচএসসি|উচ্চ মাধ্যমিক|আলিম)/.test(reqEdu)) eduEligible = hasHsc || hasDiploma || hasGraduate || hasMasters;
          else if (/(ssc|এসএসসি|মাধ্যমিক|দাখিল)/.test(reqEdu)) eduEligible = hasSsc || hasHsc || hasDiploma || hasGraduate || hasMasters;
        } else if (userEduList.length > 0 && /(mbbs|এমবিবিএস|মেডিকেল অফিসার|চিকিৎসক)/.test(titleCheck)) {
          eduEligible = hasMbbs;
        }
        if (!eduEligible) return null;

        let score = 30;
        const reasons: string[] = [];
        let skillMatched = false;
        let eduMatched = false;

        if (ageObj) {
          score += 15;
          reasons.push(`বয়সসীমা (${minAge}-${maxAllowed} বছর) পূরণ হয়েছে`);
        }

        if (isAllDistricts || (userDistrict && jobDistricts.includes(userDistrict))) {
          score += 20;
          reasons.push('জেলার যোগ্যতা মিলেছে');
        }

        if (prefCategories.length > 0 && prefCategories.some((c) => jobBlob.includes(c))) {
          score += 10;
          reasons.push('পছন্দের ক্যাটাগরির সাথে মিলেছে');
        }

        const matchedSkills = candidateSkills.filter((sk) => sk.length >= 2 && jobBlob.includes(sk));
        if (matchedSkills.length > 0) {
          score += Math.min(25, 10 + matchedSkills.length * 5);
          skillMatched = true;
          reasons.push(`দক্ষতা মিলেছে: ${matchedSkills.slice(0, 3).join(', ')}`);
        }

        if (userEduList.length > 0 && eduEligible) {
          score += 20;
          eduMatched = true;
          reasons.push('শিক্ষাগত যোগ্যতা মিলেছে');
        }

        if (reasons.length === 0) {
          reasons.push('চলমান প্রকাশিত বিজ্ঞপ্তি');
        }

        const positionsArr = Array.isArray(job.positions) ? (job.positions as any[]) : [];
        const firstPos = positionsArr[0] || {};
        const overallScore = Math.min(100, score);
        const eligibilityStatus = !((candidate as any).dob || (candidate as any).dateOfBirth) || userEduList.length === 0
          ? 'NEEDS_MORE_INFORMATION'
          : 'MEETS_VERIFIED_REQUIREMENTS';

        const flatJob = {
          ...job,
          id: job.id,
          slug: job.slug,
          title: job.titleBn || job.title,
          organization: job.organization,
          deadline: job.deadline,
          officialFee: Number(job.officialFee),
          serviceFee: Number(job.serviceFee),
          vacancy: job.totalPositions,
          salaryGrade: firstPos.salaryGrade || 'গ্রেড অনুযায়ী',
          matchScore: overallScore,
          matchReasons: reasons,
          skillMatched,
          eduMatched,
        };

        return {
          ...flatJob,
          job: flatJob,
          match: {
            overallScore,
            eligibilityStatus,
            matchReasonsBn: Array.isArray(reasons) ? reasons : [],
            qualificationGapsBn: [],
            displayBandBn:
              overallScore >= 90
                ? 'উৎকৃষ্ট'
                : overallScore >= 75
                ? 'উপযুক্ত'
                : overallScore >= 60
                ? 'ভালো'
                : 'আংশিক',
          },
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const filtered = scoredJobs
      .filter((j) => j.matchScore >= minScore)
      .sort((a, b) => b.matchScore - a.matchScore);

    return {
      recommendations: filtered.slice(0, limit),
      bestMatches: filtered.slice(0, Math.min(8, limit)),
      skillsMatches: filtered.filter((j) => j.skillMatched).slice(0, limit),
      educationMatches: filtered.filter((j) => j.eduMatched).slice(0, limit),
    };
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
      await candidateService.sendTestAlert(candidateId, { channel: cleanPayload.smsAlert ? 'sms' : 'in_app' });
    }

    return cleanPayload;
  },

  sendTestAlert: async (candidateId: string, payload: any) => {
    const channel = payload?.channel || 'in_app';
    const notifId = `NOTIF-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      select: { email: true, name: true },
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

    await prisma.notificationDelivery.create({
      data: {
        channel,
        recipient: candidate?.email || candidateId,
        title: notif.title,
        message: notif.message,
        status: 'delivered',
      },
    });

    return notif;
  },

  importResumePdf: async (candidateId: string, fileBuffer: Buffer, filename?: string) => {
    // 1. Parse using Gemini Multimodal OCR
    const parsed = await geminiUtils.parseResumeFromPdfBuffer(fileBuffer);

    // 2. Save original resume in document vault
    let savedDocUrl: string | undefined;
    try {
      const uploadDir = env.CHAKRI_UPLOAD_DIR;
      const docFilename = `${candidateId}_resume_${Date.now()}.pdf`;
      const docPath = path.join(uploadDir, 'candidate-documents', docFilename);
      fs.mkdirSync(path.dirname(docPath), { recursive: true });
      fs.writeFileSync(docPath, fileBuffer);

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
};
