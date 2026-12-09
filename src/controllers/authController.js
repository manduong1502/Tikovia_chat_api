const bcrypt = require('bcryptjs');
const prisma = require('../db');
const { deleteLocalFile, isValidAvatarUrl } = require('../utils/storage');
const {
  signUserToken,
  setCachedTokenVersion,
  invalidateCachedUserSession
} = require('../utils/session');
const { sendNotificationHelper } = require('./pushController');
const {
  getOtpCooldownRemainingSec,
  createPasswordResetOtp,
  verifyAndConsumePasswordResetOtp,
  clearPasswordResetOtp
} = require('../utils/passwordResetStore');

const MIN_PASSWORD_LENGTH = 8;
const SUPER_ADMIN_USERNAME = 'BossGk';

function isSuperAdminAccount(user) {
  return Boolean(user && typeof user.username === 'string' && user.username === SUPER_ADMIN_USERNAME);
}

const SYSTEM_USER_IDS = [
  '00000000-0000-0000-0000-000000000000',
  '00000000-0000-0000-0000-000000000001'
];

const DEFAULT_CATEGORY_TAGS = [
  { id: 'customer', name: 'Khách hàng', color: '#ef4444' },
  { id: 'family', name: 'Gia đình', color: '#ec4899' },
  { id: 'work', name: 'Công việc', color: '#f97316' },
  { id: 'friends', name: 'Bạn bè', color: '#eab308' },
  { id: 'reply_later', name: 'Trả lời sau', color: '#22c55e' },
  { id: 'colleague', name: 'Đồng nghiệp', color: '#3b82f6' }
];

function parseCategoryTags(rawJson) {
  if (!rawJson || typeof rawJson !== 'string') return DEFAULT_CATEGORY_TAGS;
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed) || parsed.length === 0) return DEFAULT_CATEGORY_TAGS;
    const seenIds = new Set();
    const clean = [];
    for (let i = 0; i < parsed.length && clean.length < 20; i++) {
      const item = parsed[i];
      if (!item || typeof item.name !== 'string' || !item.name.trim()) continue;
      let id = String(item.id || `tag_${i + 1}`).trim().slice(0, 40);
      if (!id || seenIds.has(id)) {
        id = `tag_${Date.now()}_${i + 1}`;
      }
      seenIds.add(id);
      const color = /^#[0-9a-fA-F]{6}$/.test(String(item.color || ''))
        ? String(item.color).toLowerCase()
        : '#3b82f6';
      clean.push({
        id,
        name: item.name.trim().slice(0, 30),
        color
      });
    }
    return clean.length > 0 ? clean : DEFAULT_CATEGORY_TAGS;
  } catch (e) {
    return DEFAULT_CATEGORY_TAGS;
  }
}

// Đăng ký người dùng mới
async function register(req, res) {
  try {
    const { username, password, displayName, phone, avatarUrl } = req.body;

    if (!username || !password || !displayName) {
      return res.status(400).json({ error: 'Thiếu thông tin bắt buộc' });
    }

    const usernameRegex = /^[a-zA-Z0-9_]{3,30}$/;
    if (!usernameRegex.test(username)) {
      return res.status(400).json({ error: 'Tên đăng nhập phải từ 3-30 ký tự và chỉ chứa chữ cái, số, hoặc dấu gạch dưới' });
    }

    if (displayName.length < 2 || displayName.length > 50) {
      return res.status(400).json({ error: 'Tên hiển thị phải từ 2-50 ký tự' });
    }

    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH || password.length > 72) {
      return res.status(400).json({ error: `Mật khẩu phải từ ${MIN_PASSWORD_LENGTH}-72 ký tự` });
    }

    if (avatarUrl && !isValidAvatarUrl(avatarUrl)) {
      return res.status(400).json({ error: 'Đường dẫn ảnh đại diện không hợp lệ' });
    }

    const existingUser = await prisma.user.findFirst({
      where: {
        username: { equals: username, mode: 'insensitive' }
      }
    });
    if (existingUser) {
      return res.status(400).json({ error: 'Tên đăng nhập đã tồn tại' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const user = await prisma.user.create({
      data: {
        username,
        passwordHash,
        displayName: displayName.trim(),
        phone: phone ? String(phone).trim() : null,
        avatarUrl: avatarUrl || null,
        status: 'offline',
      },
    });

    const token = signUserToken(user.id, Number(user.tokenVersion) || 0);

    res.status(201).json({
      message: 'Đăng ký thành công',
      token,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        phone: user.phone,
        avatarUrl: user.avatarUrl,
        status: user.status,
        categoryTags: parseCategoryTags(user.categoryTags)
      }
    });
  } catch (error) {
    console.error('Lỗi đăng ký:', error);
    res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống' });
  }
}

// Đăng nhập người dùng
async function login(req, res) {
  try {
    const { username, password } = req.body;

    if (!username || !password) {
      return res.status(400).json({ error: 'Thiếu tài khoản hoặc mật khẩu' });
    }

    const user = await prisma.user.findUnique({ where: { username } });
    if (!user || SYSTEM_USER_IDS.includes(user.id)) {
      return res.status(400).json({ error: 'Tài khoản hoặc mật khẩu không đúng' });
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      return res.status(400).json({ error: 'Tài khoản hoặc mật khẩu không đúng' });
    }

    const updatedUser = await prisma.user.update({
      where: { id: user.id },
      data: { status: 'online', lastSeen: new Date() }
    });

    const token = signUserToken(user.id, Number(user.tokenVersion) || 0);

    res.json({
      message: 'Đăng nhập thành công',
      token,
      user: {
        id: updatedUser.id,
        username: updatedUser.username,
        displayName: updatedUser.displayName,
        phone: updatedUser.phone,
        avatarUrl: updatedUser.avatarUrl,
        status: updatedUser.status,
        categoryTags: parseCategoryTags(updatedUser.categoryTags)
      }
    });
  } catch (error) {
    console.error('Lỗi đăng nhập:', error);
    res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống' });
  }
}

// Tìm kiếm hoặc lấy danh sách người dùng nội bộ (để tạo chat / tích chọn nhanh khi tạo nhóm)
// Khi không truyền query (hoặc query rỗng): trả về sẵn danh sách toàn bộ tài khoản nội bộ (ưu tiên đang online + xếp A-Z)
async function searchUsers(req, res) {
  try {
    const { query } = req.query;
    const currentUserId = req.userId;
    const cleanQuery = query ? String(query).trim() : '';

    const whereClause = cleanQuery
      ? {
          AND: [
            {
              OR: [
                { username: { contains: cleanQuery, mode: 'insensitive' } },
                { displayName: { contains: cleanQuery, mode: 'insensitive' } },
                { phone: { contains: cleanQuery, mode: 'insensitive' } }
              ]
            },
            { id: { notIn: [currentUserId, ...SYSTEM_USER_IDS] } }
          ]
        }
      : {
          id: { notIn: [currentUserId, ...SYSTEM_USER_IDS] }
        };

    const users = await prisma.user.findMany({
      where: whereClause,
      select: {
        id: true,
        username: true,
        displayName: true,
        avatarUrl: true,
        phone: true,
        status: true
      },
      orderBy: [{ status: 'desc' }, { displayName: 'asc' }],
      take: cleanQuery ? 100 : 200
    });

    res.json(users);
  } catch (error) {
    console.error('Lỗi tìm kiếm:', error);
    res.status(500).json({ error: 'Lỗi tìm kiếm người dùng' });
  }
}

// Lấy thông tin user hiện tại
async function getCurrentUser(req, res) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.userId },
      select: {
        id: true,
        username: true,
        displayName: true,
        avatarUrl: true,
        phone: true,
        status: true,
        categoryTags: true
      }
    });

    if (!user) {
      return res.status(404).json({ error: 'Không tìm thấy người dùng' });
    }

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.json({
      ...user,
      categoryTags: parseCategoryTags(user.categoryTags)
    });
  } catch (error) {
    console.error('Lỗi lấy thông tin cá nhân:', error);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  }
}

// Cập nhật trang cá nhân (tên hiển thị, avatar, số điện thoại, mật khẩu)
async function updateProfile(req, res) {
  try {
    const { displayName, phone, avatarUrl, password, newPassword } = req.body;
    const userId = req.userId;

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      return res.status(404).json({ error: 'Không tìm thấy người dùng' });
    }

    const updatedData = {};

    if (displayName) {
      const trimmedName = String(displayName).trim();
      if (trimmedName.length < 2 || trimmedName.length > 50) {
        return res.status(400).json({ error: 'Tên hiển thị phải từ 2-50 ký tự' });
      }
      updatedData.displayName = trimmedName;
    }
    if (phone !== undefined) {
      const cleanPhone = phone ? String(phone).trim() : null;
      if (cleanPhone && cleanPhone.length > 25) {
        return res.status(400).json({ error: 'Số điện thoại không hợp lệ' });
      }
      updatedData.phone = cleanPhone;
    }
    // Chỉ xử lý khi ảnh đại diện thực sự thay đổi (tránh chặn nhầm ảnh cũ hợp lệ khi người dùng chỉ đổi tên/số điện thoại)
    if (avatarUrl !== undefined && (avatarUrl || null) !== (user.avatarUrl || null)) {
      if (avatarUrl && !isValidAvatarUrl(avatarUrl)) {
        return res.status(400).json({ error: 'Đường dẫn ảnh đại diện không hợp lệ (chỉ chấp nhận HTTPS hoặc ảnh tải lên hệ thống)' });
      }
      if (user.avatarUrl && user.avatarUrl !== avatarUrl && user.avatarUrl.startsWith('/api/uploads/avatars/')) {
        const otherUsersCount = await prisma.user.count({
          where: { avatarUrl: user.avatarUrl, id: { not: userId } }
        });
        if (otherUsersCount === 0) {
          deleteLocalFile(user.avatarUrl, 'avatars').catch(() => {});
        }
      }
      updatedData.avatarUrl = avatarUrl ? String(avatarUrl).trim() : null;
    }

    let passwordChanged = false;
    if (password && newPassword) {
      if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > 72) {
        return res.status(400).json({ error: `Mật khẩu mới phải từ ${MIN_PASSWORD_LENGTH}-72 ký tự` });
      }
      if (newPassword === password) {
        return res.status(400).json({ error: 'Mật khẩu mới phải khác mật khẩu hiện tại' });
      }
      const isMatch = await bcrypt.compare(String(password), user.passwordHash);
      if (!isMatch) {
        return res.status(400).json({ error: 'Mật khẩu cũ không chính xác' });
      }
      updatedData.passwordHash = await bcrypt.hash(newPassword, 10);
      // Tăng tokenVersion → mọi phiên đăng nhập cũ trên các máy khác lập tức mất hiệu lực
      updatedData.tokenVersion = { increment: 1 };
      passwordChanged = true;
    }

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: updatedData,
      select: {
        id: true,
        username: true,
        displayName: true,
        avatarUrl: true,
        phone: true,
        status: true,
        categoryTags: true,
        tokenVersion: true
      }
    });

    const { tokenVersion: newTokenVersion, categoryTags: rawProfileTags, ...safeUser } = updatedUser;
    safeUser.categoryTags = parseCategoryTags(rawProfileTags);
    const responseBody = {
      message: passwordChanged
        ? 'Đổi mật khẩu thành công. Các thiết bị khác đã được đăng xuất.'
        : 'Cập nhật thông tin thành công',
      user: safeUser
    };

    if (passwordChanged) {
      setCachedTokenVersion(userId, newTokenVersion);
      // Cấp token mới cho chính thiết bị đang đổi mật khẩu để không bị đăng xuất
      responseBody.token = signUserToken(userId, newTokenVersion);

      // Gỡ đăng ký thông báo đẩy của các thiết bị khác (giữ lại thiết bị hiện tại nếu client gửi kèm endpoint)
      const keepEndpoint = typeof req.body.currentEndpoint === 'string' ? req.body.currentEndpoint : null;
      await prisma.pushSubscription
        .deleteMany({
          where: {
            userId,
            ...(keepEndpoint ? { endpoint: { not: keepEndpoint } } : {})
          }
        })
        .catch(() => {});

      // Ngắt kết nối realtime của các phiên cũ trên máy khác và yêu cầu chúng đăng xuất
      // (Socket của chính thiết bị đang đổi mật khẩu chỉ bị ngắt im lặng, client sẽ tự kết nối lại bằng token mới)
      const io = req.app.get('io');
      if (io) {
        try {
          const currentSocketId = typeof req.body.currentSocketId === 'string' ? req.body.currentSocketId : null;
          const sockets = await io.in(`user-${userId}`).fetchSockets();
          sockets.forEach((s) => {
            if ((Number(s.data?.tokenVersion) || 0) === newTokenVersion) return;
            if (s.id !== currentSocketId) {
              s.emit('force-logout', { reason: 'password-changed' });
            }
            s.disconnect(true);
          });
        } catch (e) {}
      }
    }

    res.json(responseBody);
  } catch (error) {
    console.error('Lỗi cập nhật trang cá nhân:', error);
    res.status(500).json({ error: 'Lỗi hệ thống khi cập nhật thông tin' });
  }
}

/**
 * Tìm tài khoản nhân viên theo Tên đăng nhập (ưu tiên chính xác) hoặc Số điện thoại
 */
async function resolveUserForPasswordReset(rawIdentifier) {
  const cleanId = typeof rawIdentifier === 'string' ? rawIdentifier.trim() : '';
  if (!cleanId || cleanId.length > 50) {
    return { error: 'Vui lòng nhập tên đăng nhập hoặc số điện thoại hợp lệ' };
  }

  const byUsername = await prisma.user.findFirst({
    where: {
      username: { equals: cleanId, mode: 'insensitive' },
      id: { notIn: SYSTEM_USER_IDS }
    }
  });
  if (byUsername) {
    return { user: byUsername };
  }

  const byPhoneList = await prisma.user.findMany({
    where: {
      phone: cleanId,
      id: { notIn: SYSTEM_USER_IDS }
    },
    take: 3
  });

  if (byPhoneList.length > 1) {
    return {
      error: 'Có nhiều tài khoản cùng dùng số điện thoại này. Vui lòng nhập chính xác Tên đăng nhập của bạn.'
    };
  }
  if (byPhoneList.length === 1) {
    return { user: byPhoneList[0] };
  }

  return { error: 'Không tìm thấy tài khoản khớp với tên đăng nhập hoặc số điện thoại này' };
}

// Bước 1 Quên mật khẩu: Gửi mã OTP 6 chữ số qua Thông báo đẩy (Web Push) về điện thoại của tài khoản đó
async function requestPasswordResetOtp(req, res) {
  try {
    const { identifier } = req.body || {};
    const resolved = await resolveUserForPasswordReset(identifier);
    if (resolved.error) {
      return res.status(400).json({ error: resolved.error });
    }
    const { user } = resolved;

    const cooldownSec = await getOtpCooldownRemainingSec(user.id);
    if (cooldownSec > 0) {
      return res.status(429).json({
        error: `Mã OTP vừa được gửi. Vui lòng chờ ${cooldownSec} giây trước khi yêu cầu gửi lại.`,
        cooldownSeconds: cooldownSec
      });
    }

    const io = req.app.get('io');
    let activeSocketCount = 0;
    if (io) {
      try {
        const sockets = await io.in(`user-${user.id}`).fetchSockets();
        activeSocketCount = Array.isArray(sockets) ? sockets.length : 0;
      } catch (e) {}
    }

    const savedPushCount = await prisma.pushSubscription.count({
      where: { userId: user.id }
    });

    if (savedPushCount === 0 && activeSocketCount === 0) {
      return res.status(400).json({
        error:
          'Tài khoản này chưa từng bật Thông báo trên điện thoại hoặc trình duyệt nào nên không thể nhận mã OTP tự động. Vui lòng liên hệ Quản trị viên (IT) để cấp lại mật khẩu.'
      });
    }

    const { code, expiresInSeconds, cooldownSeconds } = await createPasswordResetOtp(user.id);

    const pushResult = await sendNotificationHelper(
      user.id,
      {
        title: 'Mã khôi phục mật khẩu ChatTikovia',
        body: `Mã OTP của bạn là: ${code} (hiệu lực 5 phút). Tuyệt đối không chia sẻ mã này cho người khác.`,
        icon: '/pwa-192x192.png',
        tag: `otp-${Date.now()}`,
        type: 'password-reset-otp',
        data: {
          url: '/',
          type: 'password-reset-otp'
        }
      },
      {
        includeLoggedOutDevices: true,
        TTL: 300,
        urgency: 'high'
      }
    );

    if (io && activeSocketCount > 0) {
      io.to(`user-${user.id}`).emit('password-reset-otp', {
        code,
        expiresInSeconds
      });
    }

    if (pushResult.sent === 0 && activeSocketCount === 0) {
      await clearPasswordResetOtp(user.id);
      return res.status(400).json({
        error:
          'Thiết bị nhận thông báo cũ của tài khoản này đã hết hiệu lực kết nối. Vui lòng liên hệ Quản trị viên (IT) để cấp lại mật khẩu.'
      });
    }

    return res.json({
      message: 'Đã gửi mã OTP 6 chữ số về thiết bị nhận thông báo của bạn.',
      username: user.username,
      displayName: user.displayName,
      sentDevices: Math.max(pushResult.sent, activeSocketCount > 0 ? 1 : 0),
      expiresInSeconds,
      cooldownSeconds
    });
  } catch (error) {
    console.error('Lỗi gửi mã OTP khôi phục mật khẩu:', error);
    return res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống khi gửi mã OTP' });
  }
}

// Bước 2 Quên mật khẩu: Xác thực mã OTP 6 số, đặt mật khẩu mới, thu hồi mọi phiên cũ và đăng nhập ngay
async function resetPasswordWithOtp(req, res) {
  try {
    const { identifier, otp, newPassword } = req.body || {};

    if (!otp || !/^\d{6}$/.test(String(otp).trim())) {
      return res.status(400).json({ error: 'Mã OTP phải gồm đúng 6 chữ số' });
    }

    if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > 72) {
      return res.status(400).json({ error: `Mật khẩu mới phải từ ${MIN_PASSWORD_LENGTH}-72 ký tự` });
    }

    const resolved = await resolveUserForPasswordReset(identifier);
    if (resolved.error) {
      return res.status(400).json({ error: resolved.error });
    }
    const { user } = resolved;

    const verification = await verifyAndConsumePasswordResetOtp(user.id, otp);
    if (!verification.valid) {
      if (verification.reason === 'TOO_MANY_ATTEMPTS') {
        return res.status(400).json({
          error: 'Mã OTP đã bị huỷ do nhập sai quá 5 lần. Vui lòng bấm gửi mã mới.'
        });
      }
      if (verification.reason === 'MISMATCH') {
        return res.status(400).json({
          error: `Mã OTP không chính xác (còn ${verification.remainingAttempts} lần thử).`
        });
      }
      return res.status(400).json({
        error: 'Mã OTP đã hết hạn hoặc chưa được yêu cầu. Vui lòng bấm gửi mã mới.'
      });
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    const updatedUser = await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash,
        tokenVersion: { increment: 1 },
        status: 'online',
        lastSeen: new Date()
      },
      select: {
        id: true,
        username: true,
        displayName: true,
        avatarUrl: true,
        phone: true,
        status: true,
        categoryTags: true,
        tokenVersion: true
      }
    });

    const { tokenVersion: newTokenVersion, categoryTags: rawResetTags, ...safeUser } = updatedUser;
    safeUser.categoryTags = parseCategoryTags(rawResetTags);
    setCachedTokenVersion(user.id, newTokenVersion);

    // Tắt nhận thông báo chat trên các phiên cũ cho tới khi thiết bị đó đăng nhập lại bằng mật khẩu mới
    await prisma.pushSubscription
      .updateMany({
        where: { userId: user.id },
        data: { isActive: false }
      })
      .catch(() => {});

    // Đăng xuất tức thì mọi phiên Socket cũ
    const io = req.app.get('io');
    if (io) {
      try {
        const sockets = await io.in(`user-${user.id}`).fetchSockets();
        sockets.forEach((s) => {
          if ((Number(s.data?.tokenVersion) || 0) === newTokenVersion) return;
          s.emit('force-logout', { reason: 'password-reset' });
          s.disconnect(true);
        });
      } catch (e) {}
    }

    const token = signUserToken(user.id, newTokenVersion);
    return res.json({
      message: 'Đặt lại mật khẩu thành công',
      token,
      user: safeUser
    });
  } catch (error) {
    console.error('Lỗi đặt lại mật khẩu bằng OTP:', error);
    return res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống khi đặt lại mật khẩu' });
  }
}

// === QUẢN TRỊ HỆ THỐNG (CHỈ DÀNH ĐỘC QUYỀN CHO TÀI KHOẢN BossGk) ===
async function verifySuperAdminRequest(req, res) {
  const currentUser = await prisma.user.findUnique({
    where: { id: req.userId },
    select: { id: true, username: true }
  });
  if (!isSuperAdminAccount(currentUser)) {
    res.status(403).json({ error: 'Chỉ tài khoản Quản trị viên cấp cao mới có quyền truy cập chức năng này' });
    return null;
  }
  return currentUser;
}

// Lấy danh sách toàn bộ tài khoản người dùng hiện có trong hệ thống (trừ tài khoản bot hệ thống ảo)
async function adminListUsers(req, res) {
  try {
    const adminUser = await verifySuperAdminRequest(req, res);
    if (!adminUser) return;

    const users = await prisma.user.findMany({
      where: {
        id: { notIn: SYSTEM_USER_IDS }
      },
      select: {
        id: true,
        username: true,
        displayName: true,
        phone: true,
        avatarUrl: true,
        status: true,
        lastSeen: true,
        createdAt: true
      },
      orderBy: [{ createdAt: 'desc' }]
    });

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    return res.json({
      total: users.length,
      users
    });
  } catch (error) {
    console.error('Lỗi tải danh sách quản trị tài khoản:', error);
    return res.status(500).json({ error: 'Lỗi máy chủ khi tải danh sách tài khoản' });
  }
}

// Xóa vĩnh viễn một tài khoản khỏi hệ thống (ngắt kết nối tức thì, dọn hội thoại 1-1 và chuyển Trưởng nhóm nếu cần)
async function adminDeleteUser(req, res) {
  try {
    const adminUser = await verifySuperAdminRequest(req, res);
    if (!adminUser) return;

    const { targetUserId } = req.params;
    if (!targetUserId || SYSTEM_USER_IDS.includes(targetUserId)) {
      return res.status(400).json({ error: 'Không thể xóa tài khoản hệ thống mặc định' });
    }
    if (targetUserId === adminUser.id) {
      return res.status(400).json({ error: 'Không thể tự xóa tài khoản Quản trị viên của chính bạn' });
    }

    const targetUser = await prisma.user.findUnique({
      where: { id: targetUserId },
      select: {
        id: true,
        username: true,
        displayName: true,
        avatarUrl: true
      }
    });

    if (!targetUser) {
      return res.status(404).json({ error: 'Tài khoản không tồn tại hoặc đã bị xóa' });
    }
    if (isSuperAdminAccount(targetUser)) {
      return res.status(400).json({ error: 'Không thể xóa tài khoản Quản trị viên BossGk' });
    }

    // Kiểm tra các cuộc hội thoại có mặt tài khoản sắp bị xóa để dọn sạch phòng 1-1 và bảo toàn nhóm chung
    const userConversations = await prisma.conversation.findMany({
      where: {
        members: { some: { userId: targetUserId } }
      },
      include: {
        members: true
      }
    });

    const directConvIdsToDelete = [];
    const affectedPeerMap = new Map(); // convId -> [peerUserId]
    const updatedGroupIds = [];
    const groupPeerMap = new Map();

    for (const conv of userConversations) {
      const otherMembers = (conv.members || [])
        .filter((m) => m.userId !== targetUserId)
        .sort((a, b) => new Date(a.joinedAt || 0) - new Date(b.joinedAt || 0));

      if (!conv.isGroup || otherMembers.length === 0) {
        directConvIdsToDelete.push(conv.id);
        affectedPeerMap.set(
          conv.id,
          otherMembers.map((m) => m.userId)
        );
      } else {
        updatedGroupIds.push(conv.id);
        groupPeerMap.set(
          conv.id,
          otherMembers.map((m) => m.userId)
        );
        if (conv.createdById === targetUserId) {
          const nextLeaderId = otherMembers[0].userId;
          await prisma.conversation.update({
            where: { id: conv.id },
            data: { createdById: nextLeaderId }
          });
          await prisma.conversationMember
            .update({
              where: {
                conversationId_userId: {
                  conversationId: conv.id,
                  userId: nextLeaderId
                }
              },
              data: { role: 'creator' }
            })
            .catch(() => {});
        }
      }
    }

    if (directConvIdsToDelete.length > 0) {
      await prisma.conversation.deleteMany({
        where: { id: { in: directConvIdsToDelete } }
      });
    }

    await prisma.user.delete({
      where: { id: targetUserId }
    });

    // Thu hồi ngay bộ nhớ đệm JWT 30s để mọi request tiếp theo của tài khoản bị xóa bị chặn lập tức
    invalidateCachedUserSession(targetUserId);
    await clearPasswordResetOtp(targetUserId).catch(() => {});

    // Xóa ảnh đại diện cục bộ trên SSD nếu không có tài khoản nào khác dùng chung
    if (targetUser.avatarUrl && targetUser.avatarUrl.startsWith('/api/uploads/avatars/')) {
      prisma.user
        .count({ where: { avatarUrl: targetUser.avatarUrl } })
        .then((cnt) => {
          if (cnt === 0) {
            deleteLocalFile(targetUser.avatarUrl, 'avatars').catch(() => {});
          }
        })
        .catch(() => {});
    }

    // Ngắt kết nối Socket tức thì của tài khoản bị xóa & cập nhật danh sách chat realtime cho đồng nghiệp
    const io = req.app.get('io');
    if (io) {
      try {
        const targetSockets = await io.in(`user-${targetUserId}`).fetchSockets();
        targetSockets.forEach((s) => {
          s.emit('force-logout', { reason: 'account-deleted' });
          s.disconnect(true);
        });
      } catch (e) {}

      io.emit('user-status-changed', { userId: targetUserId, status: 'offline' });

      for (const [convId, peerIds] of affectedPeerMap.entries()) {
        peerIds.forEach((peerId) => {
          io.to(`user-${peerId}`).emit('conversation-removed', { conversationId: convId });
        });
      }
      for (const [convId, peerIds] of groupPeerMap.entries()) {
        peerIds.forEach((peerId) => {
          io.to(`user-${peerId}`).emit('conversation-updated', { conversationId: convId });
        });
      }
    }

    return res.json({
      deleted: true,
      deletedUserId: targetUserId,
      username: targetUser.username,
      message: `Đã xóa vĩnh viễn tài khoản @${targetUser.username}`
    });
  } catch (error) {
    console.error('Lỗi xóa tài khoản từ Admin:', error);
    return res.status(500).json({ error: 'Lỗi máy chủ khi xóa tài khoản' });
  }
}

// Cập nhật danh sách thẻ phân loại hội thoại của người dùng (thêm, sửa tên, đổi màu, xóa thẻ)
async function updateCategoryTags(req, res) {
  try {
    const rawTags = req.body?.tags;
    if (!Array.isArray(rawTags) || rawTags.length === 0) {
      return res.status(400).json({ error: 'Danh sách thẻ phân loại phải có ít nhất 1 thẻ' });
    }
    if (rawTags.length > 20) {
      return res.status(400).json({ error: 'Tối đa 20 thẻ phân loại cho mỗi tài khoản' });
    }

    const seenIds = new Set();
    const sanitized = [];
    for (let i = 0; i < rawTags.length; i++) {
      const item = rawTags[i];
      const name = typeof item?.name === 'string' ? item.name.trim() : '';
      if (!name) {
        return res.status(400).json({ error: 'Tên thẻ phân loại không được để trống' });
      }
      if (name.length > 30) {
        return res.status(400).json({ error: 'Tên thẻ phân loại tối đa 30 ký tự' });
      }
      let id = typeof item?.id === 'string' ? item.id.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) : '';
      if (!id || seenIds.has(id)) {
        id = `tag_${Date.now()}_${i + 1}`;
      }
      seenIds.add(id);
      const color = /^#[0-9a-fA-F]{6}$/.test(String(item?.color || ''))
        ? String(item.color).toLowerCase()
        : '#3b82f6';
      sanitized.push({ id, name, color });
    }

    await prisma.user.update({
      where: { id: req.userId },
      data: { categoryTags: JSON.stringify(sanitized) }
    });

    const validIds = sanitized.map((t) => t.id);
    await prisma.conversationMember
      .updateMany({
        where: {
          userId: req.userId,
          categoryTagId: { not: null, notIn: validIds }
        },
        data: { categoryTagId: null }
      })
      .catch(() => {});

    const io = req.app.get('io');
    if (io) {
      io.to(`user-${req.userId}`).emit('user-category-tags-sync', {
        categoryTags: sanitized
      });
    }

    return res.json({
      message: 'Đã cập nhật danh sách thẻ phân loại',
      categoryTags: sanitized
    });
  } catch (error) {
    console.error('Lỗi cập nhật thẻ phân loại:', error);
    return res.status(500).json({ error: 'Lỗi máy chủ khi lưu thẻ phân loại' });
  }
}

module.exports = {
  SUPER_ADMIN_USERNAME,
  DEFAULT_CATEGORY_TAGS,
  parseCategoryTags,
  isSuperAdminAccount,
  register,
  login,
  searchUsers,
  getCurrentUser,
  updateProfile,
  updateCategoryTags,
  requestPasswordResetOtp,
  resetPasswordWithOtp,
  adminListUsers,
  adminDeleteUser
};
