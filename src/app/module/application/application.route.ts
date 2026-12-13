import { Router } from 'express';
import { applicationController } from './application.controller';
import { checkAuth } from '../../middleware/checkAuth';

const router = Router();

router.use(checkAuth());

router.get('/', applicationController.getMyApplications);
router.get('/my-applications', applicationController.getMyApplications);
router.get('/exam-clashes', applicationController.getExamClashes);
router.post('/', applicationController.createApplication);
router.get('/:id/messages', applicationController.getApplicationMessages);
router.post('/:id/messages', applicationController.postApplicationMessage);
router.get('/:id/invoice', applicationController.getApplicationInvoice);
router.patch('/:id', applicationController.updateApplication);
router.get('/:id', applicationController.getApplicationDetails);

export const applicationRoutes = router;
