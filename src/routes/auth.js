const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const verifyToken = require('../middlewares/authMiddleware');
const { authLimiter, loginAccountLimiter, passwordResetLimiter } = require('../middlewares/rateLimiter');

router.post('/register', authLimiter, authController.register);
router.post('/login', authLimiter, loginAccountLimiter, authController.login);
router.post('/forgot-password/request', authLimiter, passwordResetLimiter, authController.requestPasswordResetOtp);
router.post('/forgot-password/reset', authLimiter, passwordResetLimiter, authController.resetPasswordWithOtp);
router.get('/search', verifyToken, authController.searchUsers);
router.get('/me', verifyToken, authController.getCurrentUser);
router.put('/profile', verifyToken, authController.updateProfile);
router.put('/category-tags', verifyToken, authController.updateCategoryTags);
router.get('/admin/users', verifyToken, authController.adminListUsers);
router.delete('/admin/users/:targetUserId', verifyToken, authController.adminDeleteUser);

module.exports = router;
