import { Router } from 'express';
import { authController } from './auth.controller';
import { authValidation } from './auth.validation';
import { validateRequest } from '../../middleware/validateRequest';
import { checkAuth } from '../../middleware/checkAuth';
import { authRateLimiter } from '../../middleware/rateLimiter';

const router = Router();

router.post('/register', authRateLimiter, validateRequest(authValidation.signUp), authController.signUp);
router.post('/signup', authRateLimiter, validateRequest(authValidation.signUp), authController.signUp);
router.post('/login', authRateLimiter, validateRequest(authValidation.login), authController.login);
router.post('/verify-email', authRateLimiter, validateRequest(authValidation.verifyOtp), authController.verifyEmail);
router.post('/resend-verification', authRateLimiter, validateRequest(authValidation.resendOtp), authController.resendOtp);
router.post('/refresh-token', authController.refreshToken);
router.post('/logout', authController.logout);
router.get('/me', checkAuth(), authController.getMe);
router.get('/check-username', authController.checkUsernameAvailability);
router.get('/change-password', checkAuth(), (_req, res) => {
  return res.status(200).json({
    success: true,
    message: 'পাসওয়ার্ড পরিবর্তন করতে POST /api/auth/change-password ব্যবহার করুন।',
  });
});
router.post('/change-password', checkAuth(), validateRequest(authValidation.changePassword), authController.changePassword);
router.post('/forgot-password', authRateLimiter, validateRequest(authValidation.forgotPassword), authController.forgotPassword);
router.post('/reset-password', authRateLimiter, validateRequest(authValidation.forgotPassword), authController.forgotPassword);
router.post('/social/google', validateRequest(authValidation.googleSignIn), authController.googleSignIn);

export const authRoutes = router;
