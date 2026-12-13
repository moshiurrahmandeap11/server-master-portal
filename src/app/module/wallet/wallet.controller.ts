import { Request, Response } from 'express';
import status from 'http-status';
import { catchAsync } from '../../shared/catchAsync';
import { sendResponse } from '../../shared/sendResponse';
import { walletService } from './wallet.service';
import { prisma } from '../../lib/prisma';

export const walletController = {
  getWalletOverview: catchAsync(async (req: Request, res: Response) => {
    const result = await walletService.getWalletOverview(req.user!.candidateId);

    return res.status(200).json({
      success: true,
      message: 'ওয়ালেট বিবরণী লোড সফল হয়েছে।',
      walletBalance: result.balance,
      balance: result.balance,
      transactions: result.transactions,
      data: result,
    });
  }),

  getTransactions: catchAsync(async (req: Request, res: Response) => {
    const result = await walletService.getWalletOverview(req.user!.candidateId);

    return res.status(200).json({
      success: true,
      walletBalance: result.balance,
      balance: result.balance,
      transactions: result.transactions,
      data: result.transactions,
    });
  }),

  rechargeWallet: catchAsync(async (req: Request, res: Response) => {
    const { amount, method, trxId } = req.body;
    const idempotencyKey =
      (req.headers['idempotency-key'] as string | undefined) ||
      (req.headers['x-idempotency-key'] as string | undefined) ||
      (req.body?.idempotencyKey as string | undefined);
    const result = await walletService.rechargeWallet(
      req.user!.candidateId,
      Number(amount),
      method,
      trxId,
      idempotencyKey,
    );

    return res.status(200).json({
      success: true,
      message: 'ওয়ালেট রিচার্জ অনুরোধ জমা হয়েছে! ভেরিফিকেশনের পর ব্যালেন্স যুক্ত হবে।',
      walletBalance: result.newBalance,
      newBalance: result.newBalance,
      transaction: result.transaction,
      data: result,
    });
  }),

  validateCoupon: catchAsync(async (req: Request, res: Response) => {
    const { code, serviceFee } = req.body;
    const result = await walletService.validateCoupon(req.user!.candidateId, code, Number(serviceFee || 50));

    sendResponse(res, {
      httpStatusCode: status.OK,
      success: true,
      message: result.message,
      data: result,
    });
  }),

  getTransactionInvoice: catchAsync(async (req: Request, res: Response) => {
    const trx = await prisma.walletTransaction.findFirst({
      where: {
        id: req.params.id,
        candidateId: req.user!.candidateId,
      },
      include: {
        candidate: { select: { name: true, nameBn: true, email: true, phone: true } },
      },
    });
    if (!trx) {
      return res.status(404).json({ success: false, message: 'ট্রানজেকশন পাওয়া যায়নি।' });
    }
    const invoiceHtml = `<!DOCTYPE html>
<html lang="bn">
<head><meta charset="utf-8"><title>ওয়ালেট ইনভয়েস - ${trx.trxId || trx.id}</title>
<style>body{font-family:sans-serif;max-width:640px;margin:24px auto;padding:24px;border:1px solid #e2e8f0;border-radius:12px;color:#0f172a}h1{font-size:20px;margin-bottom:4px}table{width:100%;border-collapse:collapse;margin-top:16px}td,th{padding:8px 12px;border-bottom:1px solid #e2e8f0;text-align:left}</style>
</head>
<body>
<h1>চাকরি সেবা — ওয়ালেট ট্রানজেকশন রসিদ</h1>
<p>রসিদ নং: <strong>${trx.trxId || trx.id}</strong> | তারিখ: ${new Date(trx.createdAt).toLocaleDateString('bn-BD')}</p>
<table>
  <tr><th>প্রার্থী</th><td>${trx.candidate?.nameBn || trx.candidate?.name || 'প্রার্থী'} (${trx.candidate?.phone || ''})</td></tr>
  <tr><th>ধরন</th><td>${trx.type} (${trx.method})</td></tr>
  <tr><th>পরিমাণ</th><td><strong>৳${Number(trx.amount)}</strong></td></tr>
  <tr><th>স্ট্যাটাস</th><td>${trx.status}</td></tr>
  <tr><th>বিবরণ</th><td>${trx.description || 'ওয়ালেট লেনদেন'}</td></tr>
</table>
</body></html>`;

    if (String(req.query.format || '').toLowerCase() === 'html') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(invoiceHtml);
    }
    return res.status(200).json({
      success: true,
      transaction: { ...trx, amount: Number(trx.amount) },
      invoiceHtml,
      data: { transaction: { ...trx, amount: Number(trx.amount) }, invoiceHtml },
    });
  }),
};
