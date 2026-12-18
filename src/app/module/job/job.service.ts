import status from 'http-status';
import { prisma } from '../../lib/prisma';
import { getCandidateAgeBounds } from '../../utils/eligibility';
import AppError from '../../errorHelpers/AppError';
import { IJobQueryFilters } from './job.interface';
import { JobStatus, Prisma } from '../../../generated/prisma';

export const formatJobItem = (j: any) => {
  if (!j) return j;
  const parsedOfficial = Number(j.officialFee);
  const officialFeeNum = j.officialFee !== null && j.officialFee !== undefined && Number.isFinite(parsedOfficial)
    ? parsedOfficial
    : (Number(j.positions?.[0]?.govtFee) || 0);
  const parsedService = Number(j.serviceFee);
  const serviceFeeNum = j.serviceFee !== null && j.serviceFee !== undefined && Number.isFinite(parsedService)
    ? parsedService
    : 50;
  const totalPostsNum = Number(j.totalPositions) || Number(j.positions?.reduce((acc: number, p: any) => acc + (Number(p.posts) || 0), 0)) || 1;
  const minEdu = j.eligibility?.education || j.positions?.[0]?.minEducation || 'বিজ্ঞপ্তি অনুসারে';
  const sal = j.positions?.[0]?.salary || j.eligibility?.salary || 'জাতীয় পে স্কেল অনুযায়ী';
  const sanitizeGrade = (val: unknown, fallback = 'সরকারি গ্রেড'): string => {
    const s = String(val || '').trim();
    if (!s || /\?{2,}/.test(s)) return fallback;
    return s;
  };
  const grd = sanitizeGrade(j.eligibility?.grade || j.positions?.[0]?.grade, 'জাতীয় বেতন স্কেল');
  const sanitizedPositions = Array.isArray(j.positions)
    ? (j.positions as any[]).map((p) => ({
        ...p,
        ...(p?.grade !== undefined ? { grade: sanitizeGrade(p.grade) } : {}),
        ...(p?.salaryGrade !== undefined ? { salaryGrade: sanitizeGrade(p.salaryGrade) } : {}),
      }))
    : j.positions;
  const catSlug = j.category?.slug || 'govt';
  const catLabel = j.category?.titleBn || 'সরকারি চাকরি';

  const diffMs = j.deadline ? (new Date(j.deadline).getTime() - Date.now()) : 0;
  const daysRemaining = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
  const deadlineStr = j.deadline ? new Date(j.deadline).toISOString().split('T')[0] : '২০২৬-১২-৩১';
  const instrObj =
    j.instructions && typeof j.instructions === 'object' && !Array.isArray(j.instructions)
      ? j.instructions
      : {};
  const eligObj =
    j.eligibility && typeof j.eligibility === 'object' && !Array.isArray(j.eligibility)
      ? j.eligibility
      : {};

  return {
    ...j,
    positions: sanitizedPositions,
    govtFee: officialFeeNum,
    officialFee: String(officialFeeNum),
    serviceFee: serviceFeeNum,
    serviceCharge: serviceFeeNum,
    totalPosts: totalPostsNum,
    totalPositions: totalPostsNum,
    minEducation: minEdu,
    salary: sal,
    grade: grd,
    category: catSlug,
    categoryLabel: catLabel,
    daysRemaining,
    deadline: deadlineStr,
    deadlineFormatted: deadlineStr,
    minAge: j.minAge ?? eligObj.minAge ?? 18,
    maxAge: j.maxAge ?? eligObj.maxAge ?? 32,
    ageCutOffDate: j.ageCutOffDate ?? eligObj.ageCutOffDate ?? '',
    districts: j.districts ?? eligObj.districts ?? 'সকল জেলা',
    circularPdfUrl: j.officialPdfUrl || (j.sourceUrl && /\.pdf(\?|$)/i.test(j.sourceUrl) ? j.sourceUrl : ''),
    circularImage: j.circularImage || j.bannerUrl || instrObj.circularImage || (/\.(png|jpe?g|webp)(\?|$)/i.test(String(j.officialPdfUrl || '')) ? j.officialPdfUrl : ''),
    officialLink: j.sourceUrl || j.officialLink || j.organizationRel?.websiteUrl || '',
    logo: j.logo || instrObj.logo || j.organizationRel?.logoUrl || j.organizationRel?.logo || j.bannerUrl || '',
    seoTitle: j.seoTitle || instrObj.seoTitle || '',
    seoDescription: j.seoDescription || instrObj.seoDescription || '',
    seoKeywords: Array.isArray(j.seoKeywords)
      ? j.seoKeywords
      : Array.isArray(instrObj.seoKeywords)
      ? instrObj.seoKeywords
      : [],
    bengaliDescription:
      j.bengaliDescription ||
      instrObj.bengaliDescription ||
      (typeof j.instructions === 'string' ? j.instructions : ''),
    applicationInstructions:
      j.applicationInstructions || instrObj.applicationInstructions || '',
    requirements: Array.isArray(j.requirements) ? j.requirements : Array.isArray(instrObj.requirements) ? instrObj.requirements : [],
    documentsRequired: Array.isArray(j.documentsRequired) ? j.documentsRequired : Array.isArray(instrObj.documentsRequired) ? instrObj.documentsRequired : [],
    selectionProcess: j.selectionProcess || instrObj.selectionProcess || '',
    faqItems: Array.isArray(j.faqItems) ? j.faqItems : Array.isArray(instrObj.faqItems) ? instrObj.faqItems : [],
    smsPrefix: j.smsPrefix || instrObj.smsPrefix || '',
    smsFormat: j.smsFormat || instrObj.smsFormat || '',
    feeRange: j.feeRange || instrObj.feeRange || (officialFeeNum > 0 ? `৳${officialFeeNum}` : 'বিনামূল্যে / বিজ্ঞপ্তি অনুযায়ী'),
    jobType: (() => {
      const catLower = String(catSlug || '').toLowerCase();
      const catIdLower = String(j.categoryId || j.category?.id || '').toLowerCase();
      return String(
        j.jobType ||
        eligObj.jobType ||
        instrObj.jobType ||
        (['private', 'private-jobs', 'cat-private', 'it', 'it-jobs', 'cat-it', 'ngo', 'ngo-jobs', 'cat-ngo'].includes(catLower) ||
         ['private', 'private-jobs', 'cat-private', 'it', 'cat-it', 'ngo', 'ngo-jobs', 'cat-ngo'].includes(catIdLower) ||
         ['external', 'assisted', 'email'].includes(String(j.submissionChannel || instrObj.submissionChannel || eligObj.submissionChannel || '').toLowerCase())
          ? 'PRIVATE'
          : 'GOVERNMENT')
      ).toUpperCase();
    })(),
    jobLocation: j.jobLocation || eligObj.jobLocation || instrObj.jobLocation || j.districts || eligObj.districts || 'বাংলাদেশ',
    eligibleDistricts: (() => {
      const catLower = String(catSlug || '').toLowerCase();
      const catIdLower = String(j.categoryId || j.category?.id || '').toLowerCase();
      const isPriv =
        String(j.jobType || eligObj.jobType || instrObj.jobType || '').toUpperCase() === 'PRIVATE' ||
        ['private', 'private-jobs', 'cat-private', 'it', 'it-jobs', 'cat-it', 'ngo', 'ngo-jobs', 'cat-ngo'].includes(catLower) ||
        ['private', 'private-jobs', 'cat-private', 'it', 'cat-it', 'ngo', 'ngo-jobs', 'cat-ngo'].includes(catIdLower) ||
        ['external', 'assisted', 'email'].includes(String(j.submissionChannel || instrObj.submissionChannel || eligObj.submissionChannel || '').toLowerCase());
      return j.eligibleDistricts || eligObj.eligibleDistricts || (isPriv ? 'সকল জেলা' : (j.districts ?? eligObj.districts ?? 'সকল জেলা'));
    })(),
    submissionChannel: j.submissionChannel || instrObj.submissionChannel || eligObj.submissionChannel || (String(eligObj.jobType || instrObj.jobType || '').toUpperCase() === 'PRIVATE' ? 'external' : 'teletalk'),
    externalApplyUrl: j.externalApplyUrl || instrObj.externalApplyUrl || eligObj.externalApplyUrl || j.sourceUrl || '',
    experience: j.experience || instrObj.experience || eligObj.experience || '',
    applicationStartDate: j.applicationStartDate || instrObj.applicationStartDate || '',
    applicationStartTime: j.applicationStartTime || instrObj.applicationStartTime || '',
    deadlineTime: j.deadlineTime || instrObj.deadlineTime || '',
    feePaymentDeadline: j.feePaymentDeadline || instrObj.feePaymentDeadline || '',
    referenceNumber: j.referenceNumber || instrObj.referenceNumber || '',
    quotaRules: j.quotaRules || instrObj.quotaRules || '',
    allowThirdDivision:
      typeof j.allowThirdDivision === 'boolean'
        ? j.allowThirdDivision
        : typeof eligObj.allowThirdDivision === 'boolean'
        ? eligObj.allowThirdDivision
        : false,
  };
};

const parsePaginationStrict = (rawPage: any, rawLimit: any) => {
  let page = 1;
  if (rawPage !== undefined && rawPage !== null && String(rawPage).trim() !== '') {
    const parsedPage = Number(rawPage);
    if (!Number.isInteger(parsedPage) || parsedPage < 1) {
      throw new AppError(status.BAD_REQUEST, 'অবৈধ page মান (ন্যূনতম ১ হতে হবে)।');
    }
    page = parsedPage;
  }

  let limit = 20;
  if (rawLimit !== undefined && rawLimit !== null && String(rawLimit).trim() !== '') {
    const parsedLimit = Number(rawLimit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      throw new AppError(status.BAD_REQUEST, 'অবৈধ limit মান (১ থেকে ১০০ এর মধ্যে হতে হবে)।');
    }
    limit = parsedLimit;
  }

  return { page, limit, skip: (page - 1) * limit };
};

const sortJobsActiveFirst = <T extends { deadline?: Date | string | null; createdAt?: Date | string | null }>(list: T[]): T[] => {
  const nowMs = Date.now();
  return [...list].sort((a, b) => {
    const da = a.deadline ? new Date(a.deadline).getTime() : Number.MAX_SAFE_INTEGER;
    const db = b.deadline ? new Date(b.deadline).getTime() : Number.MAX_SAFE_INTEGER;
    const aExpired = Number.isFinite(da) && da < nowMs;
    const bExpired = Number.isFinite(db) && db < nowMs;
    if (aExpired !== bExpired) return aExpired ? 1 : -1;
    if (!aExpired) {
      return (Number.isFinite(da) ? da : Number.MAX_SAFE_INTEGER) - (Number.isFinite(db) ? db : Number.MAX_SAFE_INTEGER);
    }
    return (Number.isFinite(db) ? db : 0) - (Number.isFinite(da) ? da : 0);
  });
};

const BD_OFFSET_MS = 6 * 60 * 60 * 1000;

const toBdDateString = (d: Date): string =>
  new Date(d.getTime() + BD_OFFSET_MS).toISOString().slice(0, 10);

const getBdTodayBounds = () => {
  const now = new Date();
  const todayStr = toBdDateString(now);
  const start = new Date(`${todayStr}T00:00:00.000+06:00`);
  const end = new Date(`${todayStr}T23:59:59.999+06:00`);
  return { now, todayStr, start, end };
};

const inferCatMatch = (
  catSlug: string,
  job: { title?: string | null; titleBn?: string | null; organization?: string | null },
): boolean => {
  const text = `${job.title || ''} ${job.titleBn || ''} ${job.organization || ''}`.toLowerCase();
  const s = catSlug.toLowerCase();
  if (s === 'govt' || s.includes('government') || s.includes('ministry') || s.includes('directorate') || s === 'bcs') {
    return /(সরকারি|মন্ত্রণালয়|অধিদপ্তর|পরিদপ্তর|কর|সরকার|বিসিএস|bcs|ministry|directorate|rail|রেলওয়ে)/.test(text);
  }
  if (s.includes('bank')) return /(ব্যাংক|bank|আর্থিক)/.test(text);
  if (s.includes('teacher') || s.includes('education')) return /(শিক্ষক|শিক্ষা|বিশ্ববিদ্যালয়|কলেজ|teacher|university|school)/.test(text);
  if (s.includes('railway')) return /(রেলওয়ে|railway)/.test(text);
  if (s.includes('medical') || s.includes('health')) return /(স্বাস্থ্য|মেডিকেল|ডাক্তার|নার্স|health|medical|mbbs)/.test(text);
  if (s.includes('engineer')) return /(ইঞ্জিনিয়ার|প্রকৌশলী|engineer|পলিটেকনিক)/.test(text);
  if (s.includes('defense') || s.includes('police')) return /(সেনাবাহিনী|পুলিশ|নৌবাহিনী|বিমান|বিজিবি|আনসার|army|police)/.test(text);
  if (s.includes('ngo') || s.includes('development')) return /(এনজিও|ngo|ব্র্যাক|brac|আশা|উন্নয়ন)/.test(text);
  if (s.includes('private')) return /(বেসরকারি|কর্পোরেট|private|company|লিমিটেড)/.test(text);
  if (s.includes('it') || s.includes('computer') || s.includes('software')) return /(কম্পিউটার|আইটি|সফটওয়্যার|ডেটা|প্রোগ্রামার|computer|software)/.test(text);
  return false;
};

const CATEGORY_ALIASES: Record<string, string[]> = {
  govt: ['govt', 'government-jobs', 'bcs', 'ministry-jobs', 'directorate-jobs'],
  'government-jobs': ['govt', 'government-jobs', 'bcs', 'ministry-jobs', 'directorate-jobs'],
  bank: ['bank', 'bank-jobs', 'bangladesh-bank', 'state-owned-banks', 'private-bank-jobs'],
  'bank-jobs': ['bank', 'bank-jobs', 'bangladesh-bank', 'state-owned-banks', 'private-bank-jobs'],
  teacher: ['teacher', 'teacher-jobs', 'education-jobs'],
  'teacher-jobs': ['teacher', 'teacher-jobs', 'education-jobs'],
  health: ['health', 'medical-jobs'],
  'medical-jobs': ['health', 'medical-jobs'],
  engineer: ['engineer', 'engineering-jobs'],
  'engineering-jobs': ['engineer', 'engineering-jobs'],
  ngo: ['ngo', 'ngo-jobs', 'development-jobs'],
  'ngo-jobs': ['ngo', 'ngo-jobs', 'development-jobs'],
  private: ['private', 'private-jobs', 'it', 'it-jobs', 'ngo', 'ngo-jobs', 'corporate'],
  'private-jobs': ['private', 'private-jobs', 'it', 'it-jobs', 'ngo', 'ngo-jobs', 'corporate'],
  it: ['it', 'it-jobs', 'computer', 'software'],
  'it-jobs': ['it', 'it-jobs', 'computer', 'software'],
  railway: ['railway', 'railway-jobs'],
  defense: ['defense', 'defense-jobs', 'police-jobs'],
};

const GOVT_AUTONOMOUS_ORG_RE =
  /(biwtc|brtc|bpdb|pgcb|desco|dpdc|wasa|reb|bredb|petrobangla|bapex|bpc|bcic|bsfic|bsec|bjmc|btmc|bscic|bangladesh\s+bank|sonali|janata|agrani|rupali|krishi|সরকারি|মন্ত্রণালয়|অধিদপ্তর|পরিদপ্তর|বিসিএস|করপোরেশন|কর্পোরেশন|কর্তৃপক্ষ|corporation|authority|directorate|ministry)/i;

const isPrivateJobRecord = (job: any): boolean => {
  const elig = (job.eligibility as any) || {};
  const instr = (job.instructions as any) || {};
  const explicitType = String(job.jobType || elig.jobType || instr.jobType || '').toUpperCase();
  if (explicitType === 'PRIVATE') return true;
  if (explicitType === 'GOVERNMENT') return false;
  const orgText = `${job.organization || ''}`;
  if (GOVT_AUTONOMOUS_ORG_RE.test(orgText)) return false;
  const slug = String(job.category?.slug || '').toLowerCase();
  const id = String(job.category?.id || job.categoryId || '').toLowerCase();
  if (['govt', 'government-jobs', 'bcs', 'cat-govt'].includes(slug) || ['govt', 'government-jobs', 'bcs', 'cat-govt'].includes(id)) {
    return false;
  }
  const catBn = String(job.category?.titleBn || '').toLowerCase();
  const subChannel = String(instr.submissionChannel || elig.submissionChannel || '').toLowerCase();
  const extUrl = String(instr.externalApplyUrl || elig.externalApplyUrl || '');
  const srcUrl = String(job.sourceUrl || '');
  return (
    ['private', 'private-jobs', 'cat-private', 'it', 'cat-it', 'ngo', 'ngo-jobs', 'cat-ngo'].includes(slug) ||
    ['private', 'private-jobs', 'cat-private', 'it', 'cat-it', 'ngo', 'ngo-jobs', 'cat-ngo'].includes(id) ||
    catBn.includes('বেসরকারি') ||
    catBn.includes('প্রাইভেট') ||
    ['external', 'assisted', 'email'].includes(subChannel) ||
    Boolean(extUrl) ||
    /bdjobs\.com/i.test(srcUrl)
  );
};

const matchesCategoryFilter = (job: any, rawCat: string): boolean => {
  const normalized = rawCat.trim().toLowerCase().replace(/^cat-/, '');
  if (!normalized || normalized === 'all') return true;
  const aliases = CATEGORY_ALIASES[normalized] || [normalized];

  const jobCatSlug = String(job.category?.slug || '').toLowerCase();
  const jobCatId = String(job.category?.id || job.categoryId || '').toLowerCase().replace(/^cat-/, '');
  const jobCatBn = String(job.category?.titleBn || '').toLowerCase();

  // Strict Private Jobs filter: never leak govt/autonomous jobs (e.g., BIWTC)
  if (normalized === 'private' || normalized === 'private-jobs') {
    return isPrivateJobRecord(job);
  }
  if (normalized === 'govt' || normalized === 'government-jobs') {
    if (isPrivateJobRecord(job)) return false;
  }

  if (jobCatSlug && (aliases.includes(jobCatSlug) || jobCatSlug === normalized)) return true;
  if (jobCatId && (aliases.includes(jobCatId) || jobCatId === normalized)) return true;
  if (aliases.includes('govt') && (jobCatBn.includes('সরকারি') || jobCatBn.includes('মন্ত্রণালয়') || jobCatBn.includes('বিসিএস'))) return true;
  if (aliases.includes('bank') && jobCatBn.includes('ব্যাংক')) return true;
  if (aliases.includes('private') && (jobCatBn.includes('বেসরকারি') || jobCatBn.includes('প্রাইভেট') || jobCatBn.includes('কর্পোরেট'))) return true;

  if (!job.categoryId) {
    if (inferCatMatch(normalized, job)) return true;
    // formatJobItem treats uncategorized jobs as 'govt' by default
    if (normalized === 'govt' || normalized === 'government-jobs') {
      const isOtherSpecific =
        inferCatMatch('bank', job) ||
        inferCatMatch('ngo', job) ||
        inferCatMatch('private', job);
      return !isOtherSpecific;
    }
  }
  return false;
};

const getJobEducationText = (job: any): string => {
  const elig = (job.eligibility as any) || {};
  const posArr = Array.isArray(job.positions) ? (job.positions as any[]) : [];
  return [
    elig.education,
    elig.minEducationLevel,
    elig.educationLevel,
    ...posArr.map((p) => p?.minEducation),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
};

const matchesEducationFilter = (job: any, rawEdu: string): boolean => {
  const edu = rawEdu.trim().toLowerCase();
  if (!edu || edu === 'all') return true;
  const text = getJobEducationText(job);
  if (!text) return false;

  if (edu === 'ssc') return /\bssc\b|এসএসসি|মাধ্যমিক/.test(text);
  if (edu === 'hsc') return /\bhsc\b|এইচএসসি|উচ্চ\s*মাধ্যমিক/.test(text);
  if (edu === 'diploma') return /diploma|ডিপ্লোমা/.test(text);
  if (edu === 'graduate') {
    return /স্নাতক(?!োত্তর)|ডিগ্রি|অনার্স|honour|bachelor|graduate|\bb\.?\s?(?:sc|a|com)\b|bsc|bba/.test(text);
  }
  if (edu === 'postgraduate') {
    return /মাস্টার্স|স্নাতকোত্তর|master|\bm\.?\s?(?:sc|a|ba|com)\b/.test(text);
  }
  if (edu === 'mbbs') return /mbbs|bds|এমবিবিএস|মেডিকেল/.test(text);
  return text.includes(edu);
};

const matchesDeadlineFilter = (job: any, rawDeadline: string): boolean => {
  const val = rawDeadline.trim().toLowerCase();
  if (!val || val === 'all') return true;
  if (!job.deadline) return false;

  const deadlineDate = new Date(job.deadline);
  if (isNaN(deadlineDate.getTime())) return false;

  const { todayStr, start, end } = getBdTodayBounds();
  const jobDeadlineBd = toBdDateString(deadlineDate);

  if (val === 'today') return jobDeadlineBd === todayStr;
  if (val === 'ongoing') return deadlineDate.getTime() >= start.getTime();
  if (/^\d{4}-\d{2}-\d{2}$/.test(val)) return jobDeadlineBd === val;

  const daysMatch = val.match(/^(\d+)d$/);
  if (daysMatch) {
    const days = Number(daysMatch[1]);
    const maxEnd = new Date(end.getTime() + days * 24 * 60 * 60 * 1000);
    return deadlineDate.getTime() >= start.getTime() && deadlineDate.getTime() <= maxEnd.getTime();
  }
  return true;
};

const matchesPublishedFilter = (job: any, rawPublished: string): boolean => {
  const val = rawPublished.trim().toLowerCase();
  if (!val || val === 'all') return true;
  if (!job.createdAt) return false;

  const created = new Date(job.createdAt);
  if (isNaN(created.getTime())) return false;

  const { now, todayStr } = getBdTodayBounds();
  const jobPubBd = toBdDateString(created);

  if (val === 'today') {
    return jobPubBd === todayStr || now.getTime() - created.getTime() <= 24 * 60 * 60 * 1000;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(val)) return jobPubBd === val;

  const daysMatch = val.match(/^(\d+)d$/);
  if (daysMatch) {
    const days = Number(daysMatch[1]);
    const minStart = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    return created.getTime() >= minStart.getTime();
  }
  return true;
};

const matchesSearchTerm = (job: any, rawSearch: string): boolean => {
  const q = rawSearch.trim().toLowerCase();
  if (!q) return true;
  const elig = (job.eligibility as any) || {};
  const posArr = Array.isArray(job.positions) ? (job.positions as any[]) : [];
  const haystack = [
    job.id,
    job.slug,
    job.title,
    job.titleBn,
    job.organization,
    job.category?.titleBn,
    elig.education,
    elig.grade,
    ...posArr.flatMap((p) => [p?.title, p?.grade, p?.minEducation, p?.salary]),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  return haystack.includes(q);
};

const computeStatusCounts = (jobs: any[]) => {
  const { now, start } = getBdTodayBounds();
  let newToday = 0;
  let ongoing = 0;
  let endingSoon = 0;
  let endingToday = 0;

  for (const job of jobs) {
    const deadlineMs = job.deadline ? new Date(job.deadline).getTime() : NaN;
    const isExpired = !Number.isFinite(deadlineMs) || deadlineMs < start.getTime();
    if (isExpired) continue;

    ongoing++;
    const createdMs = job.createdAt ? new Date(job.createdAt).getTime() : 0;
    if (createdMs >= start.getTime()) newToday++;

    const daysRemaining = Math.max(0, Math.ceil((deadlineMs - now.getTime()) / (1000 * 60 * 60 * 24)));
    if (daysRemaining > 0 && daysRemaining <= 7) endingSoon++;
    if (daysRemaining <= 1) endingToday++;
  }

  return { newToday, ongoing, endingSoon, endingToday };
};

const applyJobFilters = (jobs: any[], filters: IJobQueryFilters): any[] => {
  const searchTerm = (filters.searchTerm || filters.search || filters.q || '').trim();
  const category = (filters.category || filters.categoryId || '').trim();
  const jobTypeFilter = (filters.jobType || '').trim().toUpperCase();
  const education = (filters.education || (filters as any).minEducation || '').trim();
  const deadlineFilter = (filters.deadlineFilter || filters.deadline || (String(filters.closingSoon) === 'true' ? '3d' : '')).trim();
  const publishedFilter = (filters.publishedFilter || filters.publishedAt || '').trim();
  const statusFilter = (filters.statusFilter || '').trim().toLowerCase();
  const onlyUrgent = String(filters.onlyUrgent) === 'true';
  const organization = (filters.organization || '').trim().toLowerCase();
  const district = (filters.district || '').trim().toLowerCase();
  const calcAge = filters.calcAge !== undefined && filters.calcAge !== '' ? Number(filters.calcAge) : null;
  const calcEducation = (filters.calcEducation || '').trim().toLowerCase();

  const { now, start } = getBdTodayBounds();

  return jobs.filter((job) => {
    if (searchTerm && !matchesSearchTerm(job, searchTerm)) return false;
    if (category && category !== 'all' && !matchesCategoryFilter(job, category)) return false;
    if (jobTypeFilter === 'PRIVATE' && !isPrivateJobRecord(job)) return false;
    if (jobTypeFilter === 'GOVERNMENT' && isPrivateJobRecord(job)) return false;
    if (education && education !== 'all' && !matchesEducationFilter(job, education)) return false;
    if (deadlineFilter && deadlineFilter !== 'all' && !matchesDeadlineFilter(job, deadlineFilter)) return false;
    if (publishedFilter && publishedFilter !== 'all' && !matchesPublishedFilter(job, publishedFilter)) return false;

    if (organization && organization !== 'all') {
      if (!String(job.organization || '').toLowerCase().includes(organization)) return false;
    }

    if (district && district !== 'all') {
      const elig = (job.eligibility as any) || {};
      const isPrivate = isPrivateJobRecord(job);
      const distText = String(
        elig.eligibleDistricts || (job as any).eligibleDistricts || (isPrivate ? '' : elig.districts) || ''
      ).toLowerCase();
      if (distText && !distText.includes('সকল') && !distText.includes('সব') && !distText.includes('সমগ্র') && !distText.includes('all') && !distText.includes(district)) {
        return false;
      }
    }

    const deadlineMs = job.deadline ? new Date(job.deadline).getTime() : NaN;
    const isExpired = !Number.isFinite(deadlineMs) || deadlineMs < start.getTime();
    const daysRemaining = Number.isFinite(deadlineMs)
      ? Math.max(0, Math.ceil((deadlineMs - now.getTime()) / (1000 * 60 * 60 * 24)))
      : 15;

    if (onlyUrgent && (isExpired || daysRemaining > 3)) return false;

    if (statusFilter && statusFilter !== 'all') {
      if (isExpired) return false;
      if (statusFilter === 'new_today') {
        const createdMs = job.createdAt ? new Date(job.createdAt).getTime() : 0;
        if (createdMs < start.getTime()) return false;
      } else if (statusFilter === 'ending_soon') {
        if (daysRemaining <= 0 || daysRemaining > 7) return false;
      } else if (statusFilter === 'ending_today') {
        if (daysRemaining > 1) return false;
      }
    }

    if (calcAge !== null && Number.isFinite(calcAge)) {
      const elig = (job.eligibility as any) || {};
      const minAge = Number(elig.minAge || 18);
      const maxAge = Number(elig.maxAge || 32);
      if (calcAge < minAge || calcAge > maxAge) return false;
    }

    if (calcEducation && calcEducation !== 'any' && calcEducation !== 'all') {
      if (!matchesEducationFilter(job, calcEducation)) return false;
    }

    return true;
  });
};

export const jobService = {
  getAllJobs: async (filters: IJobQueryFilters) => {
    const { page, limit, skip } = parsePaginationStrict(filters.page, filters.limit);

    const where: Prisma.JobCircularWhereInput = {
      status: JobStatus.PUBLISHED,
      deletedAt: null,
    };

    if (filters.isFeatured !== undefined) {
      where.isFeatured = String(filters.isFeatured) === 'true';
    }

    const allPublished = await prisma.jobCircular.findMany({
      where,
      include: { category: true },
      orderBy: { deadline: 'asc' },
    });

    const statusCounts = computeStatusCounts(allPublished);
    const matched = applyJobFilters(allPublished, filters);
    const total = matched.length;
    const sortedJobs = sortJobsActiveFirst(matched).slice(skip, skip + limit);

    return {
      jobs: sortedJobs.map(formatJobItem),
      total,
      statusCounts,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        statusCounts,
      },
    };
  },

  searchJobs: async (query: Record<string, any>) => {
    const { page, limit, skip } = parsePaginationStrict(query.page, query.limit);

    const searchTerm = (query.q || query.search || query.searchTerm || '').toString().trim();
    const category = query.category?.toString().trim();

    const allPublished = await prisma.jobCircular.findMany({
      where: {
        status: JobStatus.PUBLISHED,
        deletedAt: null,
      },
      include: { category: true },
      orderBy: { createdAt: 'desc' },
    });

    const matched = applyJobFilters(allPublished, query);
    const total = matched.length;
    const sortedJobs = sortJobsActiveFirst(matched).slice(skip, skip + limit);

    if (searchTerm) {
      prisma.searchAnalyticsLog.create({
        data: { query: searchTerm, resultCount: total, category: category || 'all' },
      }).catch(() => {});
    }

    return {
      jobs: sortedJobs.map(formatJobItem),
      total,
      queryNormalized: searchTerm.toLowerCase(),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  },

  getDailyJobs: async (dateStr?: string) => {
    let targetDate = new Date();
    if (dateStr) {
      const parsed = new Date(dateStr);
      if (!isNaN(parsed.getTime())) {
        targetDate = parsed;
      }
    }

    const startOfDay = new Date(targetDate);
    startOfDay.setHours(0, 0, 0, 0);

    const endOfDay = new Date(targetDate);
    endOfDay.setHours(23, 59, 59, 999);

    const jobs = await prisma.jobCircular.findMany({
      where: {
        status: JobStatus.PUBLISHED,
        deletedAt: null,
        createdAt: {
          gte: startOfDay,
          lte: endOfDay,
        },
      },
      include: { category: true },
      orderBy: { createdAt: 'desc' },
    });

    const resultJobs = jobs.length > 0 || dateStr
      ? jobs
      : await prisma.jobCircular.findMany({
          where: { status: JobStatus.PUBLISHED, deletedAt: null },
          include: { category: true },
          take: 10,
          orderBy: { createdAt: 'desc' },
        });

    return {
      date: startOfDay.toISOString().split('T')[0],
      jobs: resultJobs.map(formatJobItem),
    };
  },

  getFeedJobs: async (feedType: string, limit = 20) => {
    const take = Math.max(1, Math.min(100, Number(limit) || 20));
    const now = new Date();

    let where: Prisma.JobCircularWhereInput = {
      status: JobStatus.PUBLISHED,
      deletedAt: null,
    };
    let orderBy: Prisma.JobCircularOrderByWithRelationInput = { createdAt: 'desc' };

    switch (feedType) {
      case 'closing-soon': {
        const threeDaysLater = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
        where.deadline = { gte: now, lte: threeDaysLater };
        orderBy = { deadline: 'asc' };
        break;
      }
      case 'deadline-today': {
        const endOfToday = new Date(now);
        endOfToday.setHours(23, 59, 59, 999);
        where.deadline = { gte: now, lte: endOfToday };
        orderBy = { deadline: 'asc' };
        break;
      }
      case 'todays-jobs': {
        const startOfToday = new Date(now);
        startOfToday.setHours(0, 0, 0, 0);
        where.createdAt = { gte: startOfToday };
        orderBy = { createdAt: 'desc' };
        break;
      }
      case 'featured-jobs': {
        where.isFeatured = true;
        orderBy = { createdAt: 'desc' };
        break;
      }
      case 'latest-jobs': {
        orderBy = { createdAt: 'desc' };
        break;
      }
      case 'updated-circulars': {
        orderBy = { updatedAt: 'desc' };
        break;
      }
      default:
        orderBy = { createdAt: 'desc' };
    }

    const jobs = await prisma.jobCircular.findMany({
      where,
      take,
      include: { category: true },
      orderBy,
    });

    return { jobs: jobs.map(formatJobItem) };
  },

  getDeadlineStatus: async (jobId: string) => {
    const job = await prisma.jobCircular.findFirst({
      where: { OR: [{ id: jobId }, { slug: jobId }], deletedAt: null },
      select: { id: true, title: true, deadline: true },
    });

    if (!job) {
      throw new AppError(status.NOT_FOUND, 'চাকরির সার্কুলার পাওয়া যায়নি।');
    }

    const now = new Date();
    const deadline = new Date(job.deadline);
    const diffMs = deadline.getTime() - now.getTime();
    const isExpired = diffMs <= 0;
    const daysRemaining = Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));
    const hoursRemaining = Math.max(0, Math.floor((diffMs % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60)));
    const minutesRemaining = Math.max(0, Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60)));

    const evalStatus = isExpired ? 'EXPIRED' : daysRemaining === 0 ? 'CLOSING_TODAY' : daysRemaining <= 3 ? 'CLOSING_SOON' : 'ACTIVE';
    const labelBn = isExpired
      ? 'সময়সীমা শেষ'
      : daysRemaining === 0
      ? 'আজই শেষ দিন'
      : daysRemaining <= 3
      ? `মাত্র ${daysRemaining} দিন বাকি`
      : `${daysRemaining} দিন বাকি`;
    const badgeColor = isExpired ? 'red' : daysRemaining <= 3 ? 'amber' : 'emerald';

    return {
      jobId: job.id,
      deadline: job.deadline,
      isExpired,
      daysRemaining,
      hoursRemaining,
      minutesRemaining,
      urgency: isExpired ? 'expired' : daysRemaining === 0 ? 'today' : daysRemaining <= 3 ? 'urgent' : 'normal',
      evaluation: {
        daysRemaining,
        hoursRemaining,
        minutesRemaining,
        status: evalStatus,
        labelBn,
        badgeColor,
        hasExactTime: true,
      },
    };
  },

  getJobDownloadInfo: async (jobId: string) => {
    const job = await prisma.jobCircular.findFirst({
      where: { OR: [{ id: jobId }, { slug: jobId }], status: JobStatus.PUBLISHED },
      select: { id: true, slug: true, title: true, officialPdfUrl: true, sourceUrl: true },
    });
    if (!job) {
      throw new AppError(status.NOT_FOUND, 'চাকরির সার্কুলার পাওয়া যায়নি।');
    }
    const target = job.officialPdfUrl || job.sourceUrl;
    if (target && /^https?:\/\//i.test(target)) {
      return {
        redirectUrl: `/api/pdf-proxy?url=${encodeURIComponent(target)}&download=1&filename=${encodeURIComponent((job.slug || job.id) + '.pdf')}`,
        officialPdfUrl: target,
      };
    }
    return {
      redirectUrl: null,
      officialPdfUrl: target || null,
      sheetUrl: `/api/circulars/${encodeURIComponent(job.id)}/page-1.svg`,
    };
  },

  reportJob: async (payload: {
    userId?: string;
    jobId?: string;
    jobTitle?: string;
    jobUrl?: string;
    issueType: string;
    issueLabel?: string;
    details: string;
    reporterName?: string;
    reporterPhone?: string;
    reporterEmail?: string;
  }) => {
    const targetJobId = (payload.jobId || 'GENERAL').trim();

    // REQ-1: Unique (userId, jobId) guard — return HTTP 409 if already reported
    let candidateEmail = payload.reporterEmail?.trim().toLowerCase() || undefined;
    let candidatePhone = payload.reporterPhone?.trim() || undefined;
    if (payload.userId && (!candidateEmail || !candidatePhone)) {
      const cand = await prisma.candidate.findUnique({
        where: { id: payload.userId },
        select: { email: true, phone: true },
      });
      if (cand?.email && !candidateEmail) candidateEmail = cand.email.toLowerCase();
      if (cand?.phone && !candidatePhone) candidatePhone = cand.phone;
    }

    const dupOr: any[] = [];
    if (payload.userId) dupOr.push({ details: { contains: `"userId":"${payload.userId}"` } });
    if (candidateEmail) dupOr.push({ candidateEmail });
    if (candidatePhone) dupOr.push({ reporterPhone: candidatePhone });

    if (dupOr.length > 0 && targetJobId !== 'GENERAL') {
      const existingReport = await prisma.jobReport.findFirst({
        where: {
          jobId: targetJobId,
          OR: dupOr,
        },
        select: { id: true },
      });
      if (existingReport) {
        throw new AppError(status.CONFLICT, 'আপনি ইতিমধ্যে এই জবে রিপোর্ট করেছেন।');
      }
    }

    const trackingCode = `REP-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

    const report = await prisma.jobReport.create({
      data: {
        id: trackingCode,
        jobId: targetJobId,
        jobTitle: payload.jobTitle || null,
        candidateEmail: candidateEmail || candidatePhone || null,
        reporterName: payload.reporterName || null,
        reporterPhone: candidatePhone || null,
        reason: payload.issueLabel || payload.issueType,
        details: JSON.stringify({
          userId: payload.userId || null,
          jobTitle: payload.jobTitle,
          jobUrl: payload.jobUrl,
          issueType: payload.issueType,
          reporterName: payload.reporterName,
          reporterPhone: candidatePhone,
          description: payload.details,
        }),
        status: 'pending',
      },
    });

    return {
      trackingCode: report.id,
      message: 'আপনার অভিযোগটি সফলভাবে নথিভুক্ত হয়েছে। আমাদের টিম যাচাই করে দ্রুত পদক্ষেপ নেবে।',
      report,
    };
  },

  getJobReport: async (trackingCode: string) => {
    const report = await prisma.jobReport.findUnique({
      where: { id: trackingCode },
    });

    if (!report) {
      throw new AppError(status.NOT_FOUND, 'এই ট্র্যাকিং নম্বরের কোনো অভিযোগ পাওয়া যায়নি।');
    }

    let parsedDetails: any = {};
    try {
      parsedDetails = typeof report.details === 'string' ? JSON.parse(report.details) : (report.details || {});
    } catch {
      parsedDetails = { description: report.details };
    }

    return {
      report: {
        id: report.id,
        trackingCode: report.id,
        reason: report.reason,
        status: report.status,
        createdAt: report.createdAt,
        ...parsedDetails,
      },
    };
  },

  subscribeJobAlerts: async (payload: {
    phone?: string;
    email?: string;
    channels?: string[];
    categories?: string[];
    divisions?: string[];
    frequency?: string;
  }) => {
    const contact = (payload.email || payload.phone || '').trim().toLowerCase();
    if (!contact) {
      throw new AppError(status.BAD_REQUEST, 'মোবাইল নম্বর বা ইমেইল প্রদান করুন।');
    }

    const sub = await prisma.jobAlertSubscription.create({
      data: {
        id: `SUB-${Date.now().toString().slice(-8)}`,
        email: contact,
        categories: {
          categories: payload.categories || [],
          divisions: payload.divisions || [],
          channels: payload.channels || ['whatsapp', 'sms'],
          phone: payload.phone,
        },
        frequency: payload.frequency || 'daily',
      },
    });

    return {
      subscription: sub,
      message: 'জব অ্যালার্ট সাবস্ক্রিপশন সফল হয়েছে! নতুন সার্কুলার প্রকাশিত হলেই আপনাকে জানানো হবে।',
    };
  },

  getJobAlertStats: async () => {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const [totalSubscribers, totalJobs, dailyDelivered] = await Promise.all([
      prisma.jobAlertSubscription.count(),
      prisma.jobCircular.count({ where: { status: JobStatus.PUBLISHED, deletedAt: null } }),
      prisma.notificationDelivery.count({ where: { createdAt: { gte: todayStart } } }),
    ]);

    return {
      stats: {
        totalSubscribers,
        totalActiveAlerts: totalJobs,
        dailyDelivered,
      },
    };
  },

  checkEligibility: async (candidateId: string | null, jobId: string, positionId?: string) => {
    const job = await prisma.jobCircular.findFirst({
      where: { OR: [{ id: jobId }, { slug: jobId }], status: JobStatus.PUBLISHED, deletedAt: null },
    });

    if (!job) {
      throw new AppError(status.NOT_FOUND, 'চাকরির সার্কুলার পাওয়া যায়নি।');
    }

    if (!candidateId) {
      return {
        status: 'need_info',
        statusLabel: 'লগইন করে প্রোফাইল যাচাই করুন',
        reasons: ['সম্পূর্ণ যোগ্যতা মূল্যায়নের জন্য অনুগ্রহ করে আপনার অ্যাকাউন্টে লগইন করুন।'],
        ageCalculated: null,
      };
    }

    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      include: { educations: true, documents: { select: { slotType: true, title: true, category: true } } },
    });

    if (!candidate) {
      return {
        status: 'need_info',
        statusLabel: 'প্রোফাইল অসম্পূর্ণ',
        reasons: ['প্রোফাইল তথ্য পাওয়া যায়নি।'],
        ageCalculated: null,
      };
    }

    const reasons: string[] = [];
    let isEligible = true;
    let missingInfo = false;

    const jobEligibility = (job.eligibility as any) || {};
    const positionsArr = Array.isArray(job.positions) ? (job.positions as any[]) : [];
    const selectedPos = positionId
      ? positionsArr.find((p, idx) => String(idx) === String(positionId) || p.id === positionId || p.title === positionId)
      : positionsArr[0];

    // Check education requirement
    const requiredEducation = String(selectedPos?.minEducation || jobEligibility.education || jobEligibility.minEducationLevel || '').trim();
    if (requiredEducation) {
      const educations = candidate.educations || [];
      if (educations.length === 0) {
        missingInfo = true;
        isEligible = false;
        reasons.push(`ন্যূনতম শিক্ষাগত যোগ্যতা (${requiredEducation}) প্রোফাইলে যোগ করা প্রয়োজন।`);
      } else {
        const eduHierarchy: Record<string, number> = { ssc: 1, hsc: 2, diploma: 2, honours: 3, graduate: 3, bachelor: 3, masters: 4 };
        const reqLower = requiredEducation.toLowerCase();
        const reqRank = reqLower.includes('মাস্টার্স') || reqLower.includes('master') ? 4
          : reqLower.includes('স্নাতক') || reqLower.includes('honour') || reqLower.includes('graduate') || reqLower.includes('bachelor') ? 3
          : reqLower.includes('এইচএসসি') || reqLower.includes('hsc') || reqLower.includes('ডিপ্লোমা') ? 2
          : reqLower.includes('এসএসসি') || reqLower.includes('ssc') ? 1 : 0;
        const maxCandidateRank = educations.reduce((mx, e) => {
          const lv = `${e.level} ${e.examTitle}`.toLowerCase();
          for (const [k, r] of Object.entries(eduHierarchy)) {
            if (lv.includes(k)) mx = Math.max(mx, r);
          }
          if (lv.includes('স্নাতকোত্তর') || lv.includes('মাস্টার্স')) mx = Math.max(mx, 4);
          else if (lv.includes('স্নাতক')) mx = Math.max(mx, 3);
          else if (lv.includes('এইচএসসি')) mx = Math.max(mx, 2);
          else if (lv.includes('এসএসসি')) mx = Math.max(mx, 1);
          return mx;
        }, 0);
        if (reqRank > 0 && maxCandidateRank > 0 && maxCandidateRank < reqRank) {
          isEligible = false;
          reasons.push(`প্রয়োজনীয় শিক্ষাগত যোগ্যতা (${requiredEducation}) পূর্ণ হয়নি।`);
        }
      }
    }

    // Check district restriction
    const allowedDistricts = String(jobEligibility.districts || '').trim();
    if (allowedDistricts && !allowedDistricts.includes('সকল') && !allowedDistricts.toLowerCase().includes('all')) {
      if (!candidate.district) {
        missingInfo = true;
        reasons.push('জেলা যাচাইয়ের জন্য আপনার প্রোফাইলে স্থায়ী জেলা যোগ করুন।');
      } else if (!allowedDistricts.toLowerCase().includes(candidate.district.toLowerCase())) {
        isEligible = false;
        reasons.push(`আপনার জেলা (${candidate.district}) এই নিয়োগের অনুমোদিত জেলার তালিকায় নেই।`);
      }
    }

    // Check exact age
    let ageCalculated: { years: number; months: number; days: number; meetsAge: boolean } | null = null;
    if (!candidate.dob) {
      missingInfo = true;
      reasons.push('বয়স যাচাইয়ের জন্য আপনার জন্মতারিখ প্রোফাইলে যোগ করুন।');
    } else {
      const birth = new Date(candidate.dob);
      if (!isNaN(birth.getTime())) {
        const refDate = new Date();
        let years = refDate.getFullYear() - birth.getFullYear();
        let months = refDate.getMonth() - birth.getMonth();
        let days = refDate.getDate() - birth.getDate();
        if (days < 0) {
          months -= 1;
          days += new Date(refDate.getFullYear(), refDate.getMonth(), 0).getDate();
        }
        if (months < 0) {
          years -= 1;
          months += 12;
        }
        const { minAge, maxAge } = getCandidateAgeBounds(candidate as any, jobEligibility, selectedPos);
        const meetsAge = years >= minAge && years <= maxAge;
        if (!meetsAge) {
          isEligible = false;
          reasons.push(`বয়স সীমা (${minAge}-${maxAge} বছর)। আপনার বর্তমান বয়স ${years} বছর ${months} মাস।`);
        }
        ageCalculated = { years, months, days, meetsAge };
      } else {
        missingInfo = true;
        reasons.push('প্রোফাইলের জন্মতারিখের ফরম্যাট সঠিক নয়।');
      }
    }

    const finalStatus = !isEligible ? 'not_eligible' : missingInfo ? 'need_info' : 'eligible';
    return {
      status: finalStatus,
      statusLabel:
        finalStatus === 'eligible'
          ? 'আপনি আবেদনের যোগ্য'
          : finalStatus === 'need_info'
          ? 'প্রোফাইল তথ্য অসম্পূর্ণ'
          : 'যোগ্যতার ঘাটতি রয়েছে',
      reasons: reasons.length > 0 ? reasons : ['আপনার বয়স, জেলা ও শিক্ষাগত যোগ্যতা সার্কুলারের শর্ত পূরণ করেছে।'],
      ageCalculated,
    };
  },

  getJobByIdOrSlug: async (identifier: string) => {
    let decoded = identifier;
    try {
      decoded = decodeURIComponent(identifier);
    } catch {}
    const slugCandidates = decoded !== identifier
      ? [{ id: identifier }, { slug: identifier }, { id: decoded }, { slug: decoded }]
      : [{ id: identifier }, { slug: identifier }];

    const job = await prisma.jobCircular.findFirst({
      where: {
        status: JobStatus.PUBLISHED,
        deletedAt: null,
        OR: slugCandidates,
      },
      include: {
        category: true,
        examNotices: { orderBy: { createdAt: 'desc' } },
        admitCards: true,
        examResults: true,
      },
    });

    if (!job) {
      throw new AppError(status.NOT_FOUND, 'চাকরির সার্কুলার খুঁজে পাওয়া যায়নি।');
    }

    // Fetch Organization metadata and lightweight related jobs in parallel
    const rawOrgId = (job as any).organizationId;
    const orgOr: any[] = [];
    if (rawOrgId) orgOr.push({ id: rawOrgId });
    if (job.organization) {
      orgOr.push({ name: job.organization });
      orgOr.push({ nameBn: job.organization });
    }

    const { start } = getBdTodayBounds();
    const [matchedOrg, relatedCandidates] = await Promise.all([
      orgOr.length > 0
        ? prisma.organization.findFirst({
            where: { OR: orgOr },
            select: { logoUrl: true, websiteUrl: true },
          })
        : Promise.resolve(null),
      prisma.jobCircular.findMany({
        where: {
          status: JobStatus.PUBLISHED,
          deletedAt: null,
          id: { not: job.id },
          deadline: { gte: start },
        },
        orderBy: { createdAt: 'desc' },
        take: 24,
        select: {
          id: true,
          slug: true,
          title: true,
          titleBn: true,
          organization: true,
          categoryId: true,
          totalPositions: true,
          deadline: true,
          eligibility: true,
          category: { select: { slug: true, titleBn: true } },
        },
      }),
    ]);

    const enrichedJob: any = matchedOrg ? { ...job, organizationRel: matchedOrg } : job;

    const currentEdu = String((job.eligibility as any)?.education || '').trim();
    const currentCatSlug = job.category?.slug || 'govt';
    const relatedJobs = relatedCandidates
      .map((other) => {
        let score = 0;
        if (other.organization && other.organization === job.organization) score += 4;
        if (other.category?.slug === currentCatSlug || (other.categoryId && other.categoryId === job.categoryId)) score += 2;
        const otherEdu = String((other.eligibility as any)?.education || '').trim();
        if (currentEdu && otherEdu && otherEdu === currentEdu) score += 1;
        return { other, score };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map(({ other }) => ({
        id: other.id,
        slug: other.slug,
        title: other.titleBn || other.title,
        organization: other.organization,
        category: other.category?.slug || 'govt',
        categoryLabel: other.category?.titleBn || 'সরকারি চাকরি',
        totalPosts: Number(other.totalPositions) || 1,
        deadline: other.deadline ? new Date(other.deadline).toISOString().split('T')[0] : '২০২৬-১২-৩১',
        status: 'OPEN',
      }));

    // Increment view count asynchronously
    prisma.jobCircular.update({
      where: { id: job.id },
      data: { viewsCount: { increment: 1 } },
    }).catch(() => {});

    return {
      ...formatJobItem(enrichedJob),
      relatedJobs,
    };
  },

  getCategories: async () => {
    const { start } = getBdTodayBounds();
    const [categories, publishedJobs] = await Promise.all([
      prisma.category.findMany({
        orderBy: { orderIndex: 'asc' },
      }),
      prisma.jobCircular.findMany({
        where: { status: JobStatus.PUBLISHED, deletedAt: null },
        select: { id: true, categoryId: true, category: true, title: true, titleBn: true, organization: true, deadline: true, eligibility: true, instructions: true, sourceUrl: true },
      }),
    ]);

    const activeJobs = publishedJobs.filter((j) => {
      const deadlineMs = j.deadline ? new Date(j.deadline).getTime() : NaN;
      return Number.isFinite(deadlineMs) && deadlineMs >= start.getTime();
    });

    return categories.map((cat) => {
      const catSlugLow = String(cat.slug || '').toLowerCase();
      const catIdLow = String(cat.id || '').toLowerCase();
      const catBnLow = String(cat.titleBn || '').toLowerCase();
      const isPrivateCategory =
        catSlugLow.includes('private') ||
        catIdLow.includes('private') ||
        catBnLow.includes('বেসরকারি');

      const catSlug = String(cat.slug || cat.id || '').toLowerCase();
      const matched = activeJobs.filter((j) =>
        isPrivateCategory ? isPrivateJobRecord(j) : matchesCategoryFilter(j, catSlug)
      );
      const resolvedCount = matched.length;
      return {
        ...cat,
        jobCount: resolvedCount,
        _count: { jobs: resolvedCount },
      };
    });
  },

  getOrganizations: async () => {
    const [orgs, publishedJobs] = await Promise.all([
      prisma.organization.findMany({
        where: { isActive: true },
        orderBy: { name: 'asc' },
      }),
      prisma.jobCircular.findMany({
        where: { status: JobStatus.PUBLISHED, deletedAt: null },
        select: { id: true, organization: true, organizationSlug: true, totalPositions: true },
      }),
    ]);

    const isCorruptedOrgName = (val?: string | null): boolean => {
      const s = String(val || '').trim();
      return !s || /\?{2,}/.test(s);
    };

    return orgs
      .filter((org) => !(isCorruptedOrgName(org.name) && isCorruptedOrgName(org.nameBn)))
      .map((org) => {
        const cleanName = isCorruptedOrgName(org.name) ? (org.nameBn || 'সরকারি প্রতিষ্ঠান') : org.name;
        const cleanNameBn = isCorruptedOrgName(org.nameBn) ? cleanName : org.nameBn;
        const matched = publishedJobs.filter(
          (j) =>
            (j.organizationSlug && j.organizationSlug === org.slug) ||
            j.organization === org.name ||
            (org.nameBn && j.organization === org.nameBn),
        );
        return {
          ...org,
          name: cleanName,
          nameBn: cleanNameBn,
          activeJobsCount: matched.length,
          totalVacancies: matched.reduce((sum, j) => sum + (j.totalPositions || 0), 0),
        };
      });
  },

  getOrganizationBySlug: async (slug: string) => {
    const org = await prisma.organization.findUnique({ where: { slug } });
    if (!org) {
      throw new AppError(status.NOT_FOUND, 'প্রতিষ্ঠানটি খুঁজে পাওয়া যায়নি।');
    }
    const jobs = await prisma.jobCircular.findMany({
      where: {
        status: JobStatus.PUBLISHED,
        deletedAt: null,
        OR: [
          { organizationSlug: org.slug },
          { organization: org.name },
          ...(org.nameBn ? [{ organization: org.nameBn }] : []),
        ],
      },
      include: { category: true },
      orderBy: { createdAt: 'desc' },
    });

    return {
      organization: org,
      jobs: jobs.map(formatJobItem),
    };
  },
};
