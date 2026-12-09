import { Request, Response } from 'express';
import status from 'http-status';
import { catchAsync } from '../../shared/catchAsync';
import { sendResponse } from '../../shared/sendResponse';
import { cmsService } from './cms.service';

export const cmsController = {
  getPage: catchAsync(async (req: Request, res: Response) => {
    const slug = req.params.slug || req.params[0] || 'home';
    const result = await cmsService.getPageBySlug(slug);

    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      message: 'পেজ কনটেন্ট লোড সফল হয়েছে।',
      page: result,
      data: result,
    });
  }),

  getAllPages: catchAsync(async (_req: Request, res: Response) => {
    const result = await cmsService.getAllPages();

    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      message: 'সমস্ত পেজের তালিকা।',
      pages: result,
      data: result,
    });
  }),

  getPlatformSettings: catchAsync(async (_req: Request, res: Response) => {
    const result = await cmsService.getPlatformSettings();

    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      message: 'প্ল্যাটফর্ম গ্লোবাল সেটিংস।',
      settings: result,
      data: result,
    });
  }),

  getAccessPolicy: catchAsync(async (_req: Request, res: Response) => {
    const result = await cmsService.getPlatformSettings();
    const operational = (result.operational as any) || {};
    const approvedFreeFeatures = [
      { id: 'f1', nameBn: 'সকল সরকারি ও বেসরকারি চাকরির সার্কুলার ব্রাউজিং', descriptionBn: 'কোনো লগইন বা ফি ছাড়াই সব লাইভ সার্কুলার, PDF ও যোগ্যতা দেখা যায়।', status: 'ACTIVE_UNIVERSAL_FREE' },
      { id: 'f2', nameBn: 'স্মার্ট ফিল্টার ও জেলা/কোটা ভিত্তিক সার্চ', descriptionBn: 'বিভাগ, জেলা, শিক্ষাগত যোগ্যতা ও বয়স অনুযায়ী তাৎক্ষণিক ফিল্টারিং।', status: 'ACTIVE_UNIVERSAL_FREE' },
      { id: 'f3', nameBn: '১০০% ফ্রি প্রোফাইল ও ডিজিটাল সিভি ভল্ট', descriptionBn: 'ব্যক্তিগত তথ্য, শিক্ষাগত যোগ্যতা ও অভিজ্ঞতা একবার সংরক্ষণ করে বারবার ব্যবহার।', status: 'ACTIVE_UNIVERSAL_FREE' },
      { id: 'f4', nameBn: 'ছবি ও স্বাক্ষর অটো-রিসাইজার (Teletalk Ready)', descriptionBn: 'টেলিটক স্ট্যান্ডার্ড ৩০০×৩০০ ছবি ও ৩০০×৮০ স্বাক্ষর বিনামূল্যে রিসাইজ।', status: 'ACTIVE_UNIVERSAL_FREE' },
      { id: 'f5', nameBn: 'জাতীয় পরিচয়পত্র ও সনদ নিরাপদ ডকুমেন্ট ভল্ট', descriptionBn: 'সকল সনদ ও এনআইডি স্ক্যান কপি এনক্রিপ্টেড ভল্টে সংরক্ষণ।', status: 'ACTIVE_UNIVERSAL_FREE' },
      { id: 'f6', nameBn: 'স্মার্ট যোগ্যতা যাচাই (Eligibility Checker)', descriptionBn: 'প্রার্থীর বয়স, জেলা ও ডিগ্রি অনুযায়ী প্রতিটি সার্কুলারের যোগ্যতা ম্যাচিং।', status: 'ACTIVE_UNIVERSAL_FREE' },
      { id: 'f7', nameBn: 'ডেডলাইন কাউন্টডাউন ও জব অ্যালার্ট নোটিফিকেশন', descriptionBn: 'আবেদনের শেষ তারিখের আগে ইন-অ্যাপ, ইমেইল ও এসএমএস রিমাইন্ডার।', status: 'ACTIVE_UNIVERSAL_FREE' },
      { id: 'f8', nameBn: 'পছন্দের চাকরি বুকমার্ক ও ওয়াচলিস্ট', descriptionBn: 'গুরুত্বপূর্ণ সার্কুলার সেভ করে আলাদা তালিকায় সংরক্ষণ।', status: 'ACTIVE_UNIVERSAL_FREE' },
      { id: 'f9', nameBn: 'অ্যাডমিট কার্ড ও অ্যাপ্লিক্যান্ট কপি ট্র্যাকিং', descriptionBn: 'আবেদনের পর রোল, ট্র্যাকিং আইডি ও প্রবেশপত্র ডাউনলোড সুবিধা।', status: 'ACTIVE_UNIVERSAL_FREE' },
      { id: 'f10', nameBn: 'বিনামূল্যে প্র্যাকটিস ও মডেল টেস্ট প্রিপারেশন', descriptionBn: 'বিসিএস, ব্যাংক ও সরকারি নিয়োগের প্র্যাকটিস প্রশ্ন অনুশীলন।', status: 'ACTIVE_UNIVERSAL_FREE' },
      { id: 'f11', nameBn: 'রিয়েল-টাইম সার্কুলার সংশোধনী ও শুদ্ধিপত্র আপডেট', descriptionBn: 'কোনো সার্কুলারের তারিখ বা পদ পরিবর্তন হলে তাৎক্ষণিক আপডেট।', status: 'ACTIVE_UNIVERSAL_FREE' },
      { id: 'f12', nameBn: 'স্বচ্ছ ওয়ালেট লেজার ও মানি রসিদ', descriptionBn: 'প্রতিটি লেনদেনের ডিজিটাল চালান ও রিফান্ড ইতিহাস।', status: 'ACTIVE_UNIVERSAL_FREE' },
      { id: 'f13', nameBn: 'রেফারেল বোনাস ও ওয়ালেট ক্যাশব্যাক সুবিধা', descriptionBn: 'বন্ধুদের আমন্ত্রণ জানিয়ে ওয়ালেটে বোনাস ক্রেডিট অর্জন।', status: 'ACTIVE_UNIVERSAL_FREE' },
      { id: 'f14', nameBn: 'কুপন ও প্রোমো ডিসকাউন্ট সাপোর্ট', descriptionBn: 'আবেদন সহায়তার সার্ভিস চার্জে বিশেষ ছাড় ও অফার ব্যবহার।', status: 'ACTIVE_UNIVERSAL_FREE' },
      { id: 'f15', nameBn: '২৪/৭ সাপোর্ট টিকিট ও হেল্প ডেস্ক', descriptionBn: 'আবেদন বা অ্যাকাউন্ট সংক্রান্ত যেকোনো সমস্যায় সরাসরি সহায়তা।', status: 'ACTIVE_UNIVERSAL_FREE' },
    ];
    res.status(status.OK).json({
      success: true,
      policy: {
        maintenanceMode: Boolean(operational.maintenanceMode),
        allowRegistration: operational.allowRegistration !== false,
        requireEmailVerification: true,
        guestBrowseEnabled: true,
        is100PercentFree: true,
        hasPaidTiers: false,
        hasPaywalls: false,
        hasSubscriptions: false,
        activeRestrictions: [],
        approvedFreeFeatures,
        policyStatementBn: 'চাকরি সেবা একটি সম্পূর্ণ উন্মুক্ত ও ফ্রি প্ল্যাটফর্ম। নিবন্ধিত সকল চাকরিপ্রার্থী কোনো প্রকার সাবস্ক্রিপশন বা অর্থ প্রদান ছাড়াই প্রতিটি ফিচার সমানভাবে ব্যবহার করতে পারেন।',
        verifiedAt: new Date().toISOString(),
      },
    });
  }),

  getMediaItems: catchAsync(async (_req: Request, res: Response) => {
    const result = await cmsService.getMediaItems();

    sendResponse(res, {
      httpStatusCode: status.OK,
      success: true,
      message: 'মিডিয়া ফাইল তালিকা।',
      data: result,
    });
  }),

  getPublicStats: catchAsync(async (_req: Request, res: Response) => {
    const result = await cmsService.getPublicStats();
    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      message: 'প্ল্যাটফর্মের লাইভ পরিসংখ্যান।',
      stats: result,
      data: result,
    });
  }),

  getPublicReviews: catchAsync(async (_req: Request, res: Response) => {
    const result = await cmsService.getPublicReviews();
    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      message: 'প্রার্থীদের মতামত তালিকা।',
      reviews: result,
      data: result,
    });
  }),

  getContentPosts: catchAsync(async (req: Request, res: Response) => {
    const kind = typeof req.query.kind === 'string' ? req.query.kind : undefined;
    const result = await cmsService.getContentPosts(kind);
    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      message: 'কনটেন্ট তালিকা।',
      posts: result,
      data: result,
    });
  }),

  getContentPostBySlug: catchAsync(async (req: Request, res: Response) => {
    const result = await cmsService.getContentPostBySlug(req.params.slug);
    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      message: 'কনটেন্ট বিস্তারিত।',
      post: result,
      data: result,
    });
  }),
};
