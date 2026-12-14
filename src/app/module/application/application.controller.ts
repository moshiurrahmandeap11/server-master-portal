import { Request, Response } from 'express';
import status from 'http-status';
import { catchAsync } from '../../shared/catchAsync';
import { applicationService } from './application.service';

export const applicationController = {
  createApplication: catchAsync(async (req: Request, res: Response) => {
    const idempotencyKey =
      (req.headers['idempotency-key'] as string | undefined) ||
      (req.headers['x-idempotency-key'] as string | undefined) ||
      (req.body?.idempotencyKey as string | undefined);
    const rawPosIdx =
      req.body?.positionIndex ??
      req.body?.posIdx ??
      req.body?.selectedPositionIndex ??
      req.query?.positionIndex ??
      req.query?.posIdx;
    const result = await applicationService.createApplication(req.user!.candidateId, {
      ...req.body,
      ...(rawPosIdx !== undefined ? { positionIndex: rawPosIdx } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });

    return res.status(201).json({
      httpStatusCode: status.CREATED,
      success: true,
      message: 'আবেদন সফলভাবে গৃহীত হয়েছে!',
      application: result,
      createdApp: result,
      data: result,
    });
  }),

  getMyApplications: catchAsync(async (req: Request, res: Response) => {
    const result = await applicationService.getMyApplications(req.user!.candidateId, {
      page: req.query.page ? Number(req.query.page) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });

    return res.status(200).json({
      httpStatusCode: status.OK,
      success: true,
      message: 'আপনার আবেদনের তালিকা।',
      applications: result.applications,
      totalApplications: result.totalApplications,
      totalSpent: result.totalSpent,
      examClashes: result.examClashes,
      meta: result.meta,
      data: result.applications,
    });
  }),

  getApplicationDetails: catchAsync(async (req: Request, res: Response) => {
    const result = await applicationService.getApplicationDetails(req.user!.candidateId, req.params.id);

    return res.status(200).json({
      httpStatusCode: status.OK,
      success: true,
      message: 'আবেদনের বিস্তারিত বিবরণ।',
      application: result,
      data: result,
    });
  }),

  updateApplication: catchAsync(async (req: Request, res: Response) => {
    const result = await applicationService.updateApplication(req.user, req.params.id, req.body);

    return res.status(200).json({
      httpStatusCode: status.OK,
      success: true,
      message: 'আবেদন তথ্য সফলভাবে আপডেট হয়েছে।',
      application: result,
      data: result,
    });
  }),

  getExamClashes: catchAsync(async (req: Request, res: Response) => {
    const clashes = await applicationService.getExamClashes(req.user!.candidateId);
    return res.status(200).json({
      httpStatusCode: status.OK,
      success: true,
      clashes,
      examClashes: clashes,
      data: clashes,
    });
  }),

  getApplicationMessages: catchAsync(async (req: Request, res: Response) => {
    const actor = (req as any).adminUser || req.user;
    const result = await applicationService.getApplicationMessages(actor, req.params.id);
    return res.status(200).json({
      httpStatusCode: status.OK,
      success: true,
      ...result,
      data: result,
    });
  }),

  postApplicationMessage: catchAsync(async (req: Request, res: Response) => {
    const actor = (req as any).adminUser || req.user;
    const result = await applicationService.postApplicationMessage(actor, req.params.id, req.body);
    return res.status(201).json({
      httpStatusCode: status.CREATED,
      success: true,
      ...result,
      data: result,
    });
  }),

  getApplicationInvoice: catchAsync(async (req: Request, res: Response) => {
    const actor = (req as any).adminUser || req.user;
    const result = await applicationService.getApplicationInvoice(actor, req.params.id);
    if (String(req.query.format || '').toLowerCase() === 'html') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(result.invoiceHtml);
    }
    return res.status(200).json({
      httpStatusCode: status.OK,
      success: true,
      ...result,
      data: result,
    });
  }),
};
