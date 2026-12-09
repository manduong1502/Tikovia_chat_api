const crypto = require('crypto');
const { redis, isRedisReady } = require('./redis');

const OTP_TTL_MS = 5 * 60 * 1000; // 5 phút
const OTP_COOLDOWN_MS = 45 * 1000; // Chờ 45 giây giữa 2 lần bấm gửi mã cho cùng 1 tài khoản
const MAX_OTP_ATTEMPTS = 5;

// Bộ nhớ đệm dự phòng khi không có Redis (hoặc khi chạy unit test offline)
const memoryStore = new Map();

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [userId, entry] of memoryStore.entries()) {
    if (now > entry.expiresAt) {
      memoryStore.delete(userId);
    }
  }
}, 60 * 1000);
if (typeof cleanupTimer.unref === 'function') {
  cleanupTimer.unref();
}

function hashOtp(userId, code) {
  return crypto.createHash('sha256').update(`otp:${userId}:${String(code).trim()}`).digest('hex');
}

function redisKey(userId) {
  return `pwdreset:otp:${userId}`;
}

async function readRecord(userId) {
  if (isRedisReady()) {
    try {
      const raw = await redis.get(redisKey(userId));
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || Date.now() > parsed.expiresAt) {
        await redis.del(redisKey(userId)).catch(() => {});
        return null;
      }
      return parsed;
    } catch (e) {
      // Fallback xuống memoryStore
    }
  }
  const entry = memoryStore.get(userId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    memoryStore.delete(userId);
    return null;
  }
  return entry;
}

async function writeRecord(userId, record) {
  const ttlMs = Math.max(1000, record.expiresAt - Date.now());
  if (isRedisReady()) {
    try {
      await redis.set(redisKey(userId), JSON.stringify(record), 'PX', ttlMs);
      return;
    } catch (e) {
      // Fallback xuống memoryStore
    }
  }
  memoryStore.set(userId, record);
}

async function clearPasswordResetOtp(userId) {
  memoryStore.delete(userId);
  if (isRedisReady()) {
    try {
      await redis.del(redisKey(userId));
    } catch (e) {}
  }
}

/**
 * Kiểm tra thời gian chờ gửi lại mã OTP (chống spam thông báo đẩy liên tục vào điện thoại nhân viên)
 */
async function getOtpCooldownRemainingSec(userId) {
  const existing = await readRecord(userId);
  if (!existing || !existing.createdAt) return 0;
  const elapsed = Date.now() - existing.createdAt;
  if (elapsed >= OTP_COOLDOWN_MS) return 0;
  return Math.ceil((OTP_COOLDOWN_MS - elapsed) / 1000);
}

/**
 * Sinh mã OTP 6 chữ số ngẫu nhiên an toàn mật mã và lưu bản băm SHA-256 (tuyệt đối không lưu mã thô)
 */
async function createPasswordResetOtp(userId) {
  const code = String(crypto.randomInt(100000, 1000000));
  const now = Date.now();
  const record = {
    hash: hashOtp(userId, code),
    attempts: 0,
    createdAt: now,
    expiresAt: now + OTP_TTL_MS
  };
  await writeRecord(userId, record);
  return {
    code,
    expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
    cooldownSeconds: Math.floor(OTP_COOLDOWN_MS / 1000)
  };
}

/**
 * Xác thực và tiêu huỷ ngay mã OTP sau khi khớp (hoặc huỷ mã nếu đoán sai quá 5 lần để chống brute-force)
 */
async function verifyAndConsumePasswordResetOtp(userId, submittedCode) {
  const cleanCode = String(submittedCode || '').trim();
  if (!/^\d{6}$/.test(cleanCode)) {
    return { valid: false, reason: 'INVALID_FORMAT' };
  }

  const record = await readRecord(userId);
  if (!record) {
    return { valid: false, reason: 'EXPIRED_OR_MISSING' };
  }

  const expectedBuf = Buffer.from(record.hash, 'hex');
  const actualBuf = Buffer.from(hashOtp(userId, cleanCode), 'hex');
  const isMatch =
    expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);

  if (isMatch) {
    await clearPasswordResetOtp(userId);
    return { valid: true };
  }

  const nextAttempts = (Number(record.attempts) || 0) + 1;
  if (nextAttempts >= MAX_OTP_ATTEMPTS) {
    await clearPasswordResetOtp(userId);
    return { valid: false, reason: 'TOO_MANY_ATTEMPTS', remainingAttempts: 0 };
  }

  await writeRecord(userId, { ...record, attempts: nextAttempts });
  return {
    valid: false,
    reason: 'MISMATCH',
    remainingAttempts: MAX_OTP_ATTEMPTS - nextAttempts
  };
}

module.exports = {
  OTP_TTL_MS,
  OTP_COOLDOWN_MS,
  MAX_OTP_ATTEMPTS,
  getOtpCooldownRemainingSec,
  createPasswordResetOtp,
  verifyAndConsumePasswordResetOtp,
  clearPasswordResetOtp
};
