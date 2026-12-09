const h = require('./helpers');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const chat = h.requireSrc('controllers/chatController');
const auth = h.requireSrc('controllers/authController');
const push = h.requireSrc('controllers/pushController');

beforeEach(() => h.resetMocks());

const member = (conversationId, userId, extra = {}) => ({ conversationId, userId, role: 'member', ...extra });

test('Xem tin nhắn: người ngoài phòng bị chặn 403', async () => {
  h.setMock('conversationMember.findUnique', async () => null);
  const { req, res, next, done } = h.mockHttp({ userId: 'OUTSIDER', params: { conversationId: 'C1' } });
  chat.getMessages(req, res, next);
  await done;
  assert.equal(res.statusCode, 403);
  assert.equal(h.findCalls('message', 'findMany').length, 0, 'không được truy vấn tin nhắn');
});

test('Đổi biệt danh: không thể sửa biệt danh người không thuộc phòng', async () => {
  h.setMock('conversationMember.findUnique', async ({ where }) =>
    where.conversationId_userId.userId === 'U1' ? member('C1', 'U1') : null
  );
  const { req, res, next, done } = h.mockHttp({
    userId: 'U1',
    params: { conversationId: 'C1' },
    body: { targetUserId: 'STRANGER', nickname: 'abc' }
  });
  chat.setNickname(req, res, next);
  await done;
  assert.equal(res.statusCode, 403);
  assert.equal(h.findCalls('conversationMember', 'update').length, 0);
});

test('Nhắc hẹn: không thể gắn vào tin nhắn của phòng khác', async () => {
  h.setMock('message.findUnique', async () => ({ id: 'M-SECRET', conversationId: 'C-SECRET' }));
  h.setMock('conversationMember.findUnique', async () => member('C1', 'U1'));
  const { req, res, next, done } = h.mockHttp({
    userId: 'U1',
    body: { conversationId: 'C1', messageId: 'M-SECRET', title: 'Họp', remindAt: new Date(Date.now() + 60000).toISOString() }
  });
  chat.createReminder(req, res, next);
  await done;
  assert.equal(res.statusCode, 403);
  assert.equal(h.findCalls('reminder', 'create').length, 0);
});

test('Xoá thành viên: chỉ Trưởng nhóm được mời người khác ra khỏi nhóm', async () => {
  h.setMock('conversation.findUnique', async () => ({
    id: 'G1',
    isGroup: true,
    createdById: 'LEADER',
    members: [member('G1', 'LEADER'), member('G1', 'U1'), member('G1', 'U2')]
  }));
  const { req, res, next, done } = h.mockHttp({ userId: 'U1', params: { conversationId: 'G1', userId: 'U2' } });
  chat.removeGroupMember(req, res, next);
  await done;
  assert.equal(res.statusCode, 403);
  assert.equal(h.findCalls('conversationMember', 'delete').length, 0);
});

test('Sửa thông tin nhóm: thành viên thường bị chặn, Trưởng nhóm không thể đặt ảnh trỏ sang tệp đính kèm', async () => {
  const group = {
    id: 'G1',
    isGroup: true,
    createdById: 'LEADER',
    avatarUrl: null,
    name: 'Kho',
    members: [member('G1', 'LEADER'), member('G1', 'U1')]
  };
  h.setMock('conversation.findUnique', async () => group);

  let ctx = h.mockHttp({ userId: 'U1', params: { conversationId: 'G1' }, body: { name: 'Hack' } });
  chat.updateGroupDetails(ctx.req, ctx.res, ctx.next);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 403);

  ctx = h.mockHttp({
    userId: 'LEADER',
    params: { conversationId: 'G1' },
    body: { avatarUrl: '/api/uploads/files/2026-11/hop-dong.pdf' }
  });
  chat.updateGroupDetails(ctx.req, ctx.res, ctx.next);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 400);
  assert.equal(h.findCalls('conversation', 'update').length, 0);
});

test('Tạo cuộc trò chuyện: bỏ qua ID không tồn tại và tài khoản hệ thống ảo', async () => {
  h.setMock('user.findMany', async () => []);
  const { req, res, next, done } = h.mockHttp({
    userId: 'U1',
    body: { isGroup: true, name: 'Test', memberIds: ['GHOST', '00000000-0000-0000-0000-000000000001'] }
  });
  chat.createConversation(req, res, next);
  await done;
  assert.equal(res.statusCode, 400);
  assert.equal(h.findCalls('conversation', 'create').length, 0);
  const where = h.findCalls('user', 'findMany')[0].args[0].where;
  assert.ok(where.id.notIn.includes('00000000-0000-0000-0000-000000000001'));
});

test('Huỷ thông báo đẩy khi đăng xuất: chỉ tắt nhận tin của chính mình và giữ liên kết nhận OTP', async () => {
  const { req, res, done } = h.mockHttp({ userId: 'U1', body: { endpoint: 'https://fcm.googleapis.com/fcm/send/VICTIM' } });
  push.unsubscribe(req, res);
  await done;
  const upd = h.findCalls('pushSubscription', 'updateMany')[0];
  assert.equal(upd.args[0].where.userId, 'U1');
  assert.equal(upd.args[0].data.isActive, false);
});

test('Đăng ký thông báo đẩy: từ chối endpoint trỏ vào mạng nội bộ', async () => {
  const { req, res, done } = h.mockHttp({
    userId: 'U1',
    body: { subscription: { endpoint: 'https://127.0.0.1:4003/hook', keys: { p256dh: 'a', auth: 'b' } } }
  });
  push.subscribe(req, res);
  await done;
  assert.equal(res.statusCode, 400);
  assert.equal(h.findCalls('pushSubscription', 'upsert').length, 0);
});

test('Đăng ký tài khoản: mật khẩu tối thiểu 8 ký tự', async () => {
  const { req, res, done } = h.mockHttp({ body: { username: 'nhanvien1', password: '1234567', displayName: 'Nhân viên' } });
  auth.register(req, res);
  await done;
  assert.equal(res.statusCode, 400);
  assert.equal(h.findCalls('user', 'create').length, 0);
});

test('Hồ sơ: đổi tên không bị chặn bởi ảnh đại diện cũ (dữ liệu cũ vẫn dùng được)', async () => {
  const legacyAvatar = 'http://localhost:5000/api/uploads/old-format.png';
  h.setMock('user.findUnique', async () => ({ id: 'U1', avatarUrl: legacyAvatar, passwordHash: 'x' }));
  h.setMock('user.update', async ({ data }) => ({ id: 'U1', username: 'u1', displayName: data.displayName, avatarUrl: legacyAvatar, phone: null, status: 'online', tokenVersion: 0 }));
  const { req, res, done } = h.mockHttp({ userId: 'U1', body: { displayName: 'Tên mới', avatarUrl: legacyAvatar } });
  auth.updateProfile(req, res);
  await done;
  assert.equal(res.statusCode, 200);
  assert.equal(h.findCalls('user', 'update')[0].args[0].data.avatarUrl, undefined, 'không được ghi đè ảnh cũ');
});

test('Đổi mật khẩu: cấp token mới, thu hồi phiên cũ và gỡ thông báo của máy khác', async () => {
  const passwordHash = await bcrypt.hash('MatKhauCu123', 4);
  h.setMock('user.findUnique', async () => ({ id: 'U-PW', avatarUrl: null, passwordHash }));
  h.setMock('user.update', async () => ({ id: 'U-PW', username: 'u', displayName: 'U', avatarUrl: null, phone: null, status: 'online', tokenVersion: 5 }));

  const disconnected = [];
  const logoutNotified = [];
  const fakeSockets = [
    { id: 'this-device', data: { tokenVersion: 4 }, emit: (ev) => logoutNotified.push(['this-device', ev]), disconnect: () => disconnected.push('this-device') },
    { id: 'old-phone', data: { tokenVersion: 4 }, emit: (ev) => logoutNotified.push(['old-phone', ev]), disconnect: () => disconnected.push('old-phone') }
  ];
  const io = { in: () => ({ fetchSockets: async () => fakeSockets }) };

  const { req, res, done } = h.mockHttp({
    userId: 'U-PW',
    io,
    body: {
      password: 'MatKhauCu123',
      newPassword: 'MatKhauMoi456',
      currentSocketId: 'this-device',
      currentEndpoint: 'https://fcm.googleapis.com/fcm/send/THIS'
    }
  });
  auth.updateProfile(req, res);
  await done;

  assert.equal(res.statusCode, 200);
  assert.ok(res.body.token, 'thiết bị hiện tại nhận token mới');
  assert.equal(jwt.decode(res.body.token).tv, 5);
  assert.equal(res.body.user.tokenVersion, undefined, 'không lộ tokenVersion ra client');
  assert.deepEqual(h.findCalls('user', 'update')[0].args[0].data.tokenVersion, { increment: 1 });

  const del = h.findCalls('pushSubscription', 'deleteMany')[0].args[0].where;
  assert.equal(del.userId, 'U-PW');
  assert.deepEqual(del.endpoint, { not: 'https://fcm.googleapis.com/fcm/send/THIS' });

  assert.deepEqual(disconnected.sort(), ['old-phone', 'this-device']);
  assert.deepEqual(logoutNotified, [['old-phone', 'force-logout']], 'chỉ máy cũ bị báo đăng xuất');
});

test('Đổi mật khẩu: sai mật khẩu cũ thì không thay đổi gì', async () => {
  const passwordHash = await bcrypt.hash('MatKhauCu123', 4);
  h.setMock('user.findUnique', async () => ({ id: 'U1', avatarUrl: null, passwordHash }));
  const { req, res, done } = h.mockHttp({ userId: 'U1', body: { password: 'SaiMatKhau', newPassword: 'MatKhauMoi456' } });
  auth.updateProfile(req, res);
  await done;
  assert.equal(res.statusCode, 400);
  assert.equal(h.findCalls('user', 'update').length, 0);
});

test('Tạo nhóm nhanh: searchUsers không truyền query vẫn trả sẵn danh sách acc nội bộ (trừ bản thân & bot hệ thống)', async () => {
  let capturedArgs = null;
  h.setMock('user.findMany', async (args) => {
    capturedArgs = args;
    return [
      { id: 'U2', username: 'chichu', displayName: 'Chị Chủ', status: 'online' },
      { id: 'U3', username: 'nhanvien1', displayName: 'Nhân Viên 1', status: 'offline' }
    ];
  });
  const { req, res, done } = h.mockHttp({ userId: 'U1', query: {} });
  await auth.searchUsers(req, res);
  await done;
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.length, 2);
  assert.ok(capturedArgs.where.id.notIn.includes('U1'));
  assert.ok(capturedArgs.where.id.notIn.includes('00000000-0000-0000-0000-000000000000'));
});

test('Danh sách tin ghim: chặn người ngoài phòng (403) và trả toàn bộ tin đang ghim cho thành viên', async () => {
  h.setMock('conversationMember.findUnique', async () => null);
  const outsider = h.mockHttp({ userId: 'OUTSIDER', params: { conversationId: 'CONV-PIN' } });
  chat.getPinnedMessages(outsider.req, outsider.res);
  await outsider.done;
  assert.equal(outsider.res.statusCode, 403);

  h.setMock('conversationMember.findUnique', async () => ({ userId: 'MEMBER-1' }));
  h.setMock('message.findMany', async (args) => {
    assert.equal(args.where.conversationId, 'CONV-PIN');
    assert.equal(args.where.isPinned, true);
    assert.equal(args.where.isRecalled, false);
    return [
      { id: 'PIN-2', type: 'text', content: 'Link tài liệu', isPinned: true, sender: { id: 'U2', displayName: 'Đức' } },
      { id: 'PIN-1', type: 'text', content: 'SĐT hotline', isPinned: true, sender: { id: 'U1', displayName: 'Mẫn' } }
    ];
  });
  const memberReq = h.mockHttp({ userId: 'MEMBER-1', params: { conversationId: 'CONV-PIN' } });
  chat.getPinnedMessages(memberReq.req, memberReq.res);
  await memberReq.done;
  assert.equal(memberReq.res.statusCode, 200);
  assert.equal(memberReq.res.body.length, 2);
});

test('Quên mật khẩu: từ chối rõ ràng khi tài khoản chưa từng đăng ký thông báo trên thiết bị nào', async () => {
  h.setMock('user.findFirst', async () => ({ id: 'U-NOPUSH', username: 'nv_moi', displayName: 'NV Mới' }));
  h.setMock('pushSubscription.count', async () => 0);

  const ctx = h.mockHttp({ body: { identifier: 'nv_moi' } });
  await auth.requestPasswordResetOtp(ctx.req, ctx.res);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 400);
  assert.match(ctx.res.body.error, /chưa từng bật Thông báo/i);
});

test('Quên mật khẩu: gửi OTP 6 số, chặn spam cooldown, huỷ sau 5 lần đoán sai và nâng tokenVersion khi đúng OTP', async () => {
  const resetStore = h.requireSrc('utils/passwordResetStore');
  await resetStore.clearPasswordResetOtp('U-OTP');

  h.setMock('user.findFirst', async () => ({
    id: 'U-OTP',
    username: 'bone',
    displayName: 'Q.Giao',
    tokenVersion: 2
  }));
  h.setMock('pushSubscription.count', async () => 0);
  h.setMock('pushSubscription.findMany', async () => []);

  let emittedOtp = null;
  const fakePhoneSocket = {
    id: 'phone-1',
    data: { tokenVersion: 2 },
    emit: () => {},
    disconnect: () => {}
  };
  const io = {
    in: () => ({ fetchSockets: async () => [fakePhoneSocket] }),
    to: () => ({
      emit: (ev, payload) => {
        if (ev === 'password-reset-otp') emittedOtp = payload.code;
      }
    })
  };

  // 1. Yêu cầu mã OTP lần đầu thành công
  let ctx = h.mockHttp({ io, body: { identifier: 'bone' } });
  await auth.requestPasswordResetOtp(ctx.req, ctx.res);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 200);
  assert.match(emittedOtp, /^\d{6}$/);

  // 2. Bấm gửi lại ngay lập tức bị chặn 429 cooldown 45s
  ctx = h.mockHttp({ io, body: { identifier: 'bone' } });
  await auth.requestPasswordResetOtp(ctx.req, ctx.res);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 429);

  // 3. Đoán sai 5 lần liên tiếp -> mã OTP tự huỷ chống brute-force
  const wrongOtp = emittedOtp === '000000' ? '999999' : '000000';
  for (let attempt = 1; attempt <= 5; attempt++) {
    const bad = h.mockHttp({ io, body: { identifier: 'bone', otp: wrongOtp, newPassword: 'NewPassword123' } });
    await auth.resetPasswordWithOtp(bad.req, bad.res);
    await bad.done;
    assert.equal(bad.res.statusCode, 400);
  }
  assert.equal(h.findCalls('user', 'update').length, 0);

  // Thử lại bằng chính mã cũ sau khi đã bị huỷ -> vẫn từ chối 400
  const burned = h.mockHttp({ io, body: { identifier: 'bone', otp: emittedOtp, newPassword: 'NewPassword123' } });
  await auth.resetPasswordWithOtp(burned.req, burned.res);
  await burned.done;
  assert.equal(burned.res.statusCode, 400);

  // 4. Cấp mã mới và nhập đúng OTP -> đổi mật khẩu, nâng tokenVersion = 3, trả JWT mới
  emittedOtp = null;
  ctx = h.mockHttp({ io, body: { identifier: 'bone' } });
  await auth.requestPasswordResetOtp(ctx.req, ctx.res);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 200);
  assert.match(emittedOtp, /^\d{6}$/);

  h.setMock('user.update', async ({ data }) => {
    assert.deepEqual(data.tokenVersion, { increment: 1 });
    assert.ok(await bcrypt.compare('MatKhauMoi2026', data.passwordHash));
    return {
      id: 'U-OTP',
      username: 'bone',
      displayName: 'Q.Giao',
      avatarUrl: null,
      phone: '0702536927',
      status: 'online',
      tokenVersion: 3
    };
  });

  const okCtx = h.mockHttp({ io, body: { identifier: 'bone', otp: emittedOtp, newPassword: 'MatKhauMoi2026' } });
  await auth.resetPasswordWithOtp(okCtx.req, okCtx.res);
  await okCtx.done;
  assert.equal(okCtx.res.statusCode, 200);
  assert.equal(jwt.decode(okCtx.res.body.token).tv, 3);
  assert.equal(okCtx.res.body.user.tokenVersion, undefined);
});

test('Ghim cuộc hội thoại: chặn người ngoài phòng (403) và lưu isPinned riêng cho thành viên', async () => {
  h.setMock('conversationMember.findUnique', async () => null);
  const outsider = h.mockHttp({ userId: 'OUTSIDER', params: { conversationId: 'C1' }, body: { isPinned: true } });
  chat.togglePinConversation(outsider.req, outsider.res, outsider.next);
  await outsider.done;
  assert.equal(outsider.res.statusCode, 403);

  h.setMock('conversationMember.findUnique', async () => ({ userId: 'U1', conversationId: 'C1', isPinned: false }));
  const memberReq = h.mockHttp({ userId: 'U1', params: { conversationId: 'C1' }, body: { isPinned: true } });
  chat.togglePinConversation(memberReq.req, memberReq.res, memberReq.next);
  await memberReq.done;
  assert.equal(memberReq.res.statusCode, 200);
  assert.equal(memberReq.res.body.isPinned, true);
  const upd = h.findCalls('conversationMember', 'update')[0];
  assert.equal(upd.args[0].data.isPinned, true);
  assert.ok(upd.args[0].data.pinnedAt instanceof Date);
});

test('Xóa cuộc hội thoại ở phía tôi: đánh dấu xóa toàn bộ tin cũ của riêng user và đặt deletedAt', async () => {
  h.setMock('conversationMember.findUnique', async () => ({ userId: 'U1', conversationId: 'C-DEL' }));
  h.setMock('message.findMany', async () => [{ id: 'M1' }, { id: 'M2' }]);

  const ctx = h.mockHttp({ userId: 'U1', params: { conversationId: 'C-DEL' } });
  chat.deleteConversationForMe(ctx.req, ctx.res, ctx.next);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 200);

  const bulkIns = h.findCalls('messageDeletion', 'createMany')[0];
  assert.equal(bulkIns.args[0].data.length, 2);
  assert.ok(bulkIns.args[0].data.every((row) => row.userId === 'U1'));

  const memberUpd = h.findCalls('conversationMember', 'update')[0];
  assert.ok(memberUpd.args[0].data.deletedAt instanceof Date);
  assert.equal(memberUpd.args[0].data.isPinned, false);
});

test('Xóa nhiều tin nhắn ở phía tôi: chặn IDOR sang phòng khác (403) và cho phép xóa hàng loạt trong phòng của mình', async () => {
  h.setMock('message.findMany', async () => [
    { id: 'M-OWN', conversationId: 'C-OWN' },
    { id: 'M-SECRET', conversationId: 'C-SECRET' }
  ]);
  h.setMock('conversationMember.findMany', async () => [{ conversationId: 'C-OWN' }]);

  const idorCtx = h.mockHttp({ userId: 'U1', body: { messageIds: ['M-OWN', 'M-SECRET'] } });
  chat.bulkDeleteMessagesForMe(idorCtx.req, idorCtx.res, idorCtx.next);
  await idorCtx.done;
  assert.equal(idorCtx.res.statusCode, 403);
  assert.equal(h.findCalls('messageDeletion', 'createMany').length, 0);

  h.resetMocks();
  h.setMock('message.findMany', async () => [
    { id: 'M1', conversationId: 'C-OWN' },
    { id: 'M2', conversationId: 'C-OWN' }
  ]);
  h.setMock('conversationMember.findMany', async () => [{ conversationId: 'C-OWN' }]);

  const okCtx = h.mockHttp({ userId: 'U1', body: { messageIds: ['M1', 'M2'] } });
  chat.bulkDeleteMessagesForMe(okCtx.req, okCtx.res, okCtx.next);
  await okCtx.done;
  assert.equal(okCtx.res.statusCode, 200);
  assert.deepEqual(okCtx.res.body.deletedIds, ['M1', 'M2']);
  assert.equal(h.findCalls('messageDeletion', 'createMany').length, 1);
});

test('Xóa vĩnh viễn hội thoại 2 phía: 1-1 xóa sạch cho cả 2 người; nhóm chỉ Trưởng nhóm mới được giải tán', async () => {
  // 1. Người ngoài bị chặn 403
  h.setMock('conversation.findUnique', async () => ({
    id: 'DM-1',
    isGroup: false,
    members: [{ userId: 'U1', role: 'creator' }, { userId: 'U2', role: 'member' }]
  }));
  let ctx = h.mockHttp({ userId: 'STRANGER', params: { conversationId: 'DM-1' } });
  chat.deleteConversationForEveryone(ctx.req, ctx.res, ctx.next);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 403);
  assert.equal(h.findCalls('conversation', 'delete').length, 0);

  // 2. Trong chat 1-1: người thứ 2 (U2) xóa được toàn bộ cuộc hội thoại cho cả 2 phía và báo realtime cho cả U1 + U2
  const notifiedUsers = [];
  const io = {
    in: () => ({ socketsLeave: () => {} }),
    to: (room) => ({ emit: (ev) => { if (ev === 'conversation-removed') notifiedUsers.push(room); } })
  };
  h.setMock('message.findMany', async () => []);
  ctx = h.mockHttp({ userId: 'U2', io, params: { conversationId: 'DM-1' } });
  chat.deleteConversationForEveryone(ctx.req, ctx.res, ctx.next);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 200);
  assert.equal(h.findCalls('conversation', 'delete').length, 1);
  assert.deepEqual(notifiedUsers.sort(), ['user-U1', 'user-U2']);

  // 3. Trong nhóm chat: thành viên thường bị chặn 403, Trưởng nhóm xóa được
  h.resetMocks();
  h.setMock('conversation.findUnique', async () => ({
    id: 'GRP-1',
    isGroup: true,
    createdById: 'LEADER',
    members: [{ userId: 'LEADER', role: 'creator' }, { userId: 'MEMBER', role: 'member' }]
  }));
  ctx = h.mockHttp({ userId: 'MEMBER', params: { conversationId: 'GRP-1' } });
  chat.deleteConversationForEveryone(ctx.req, ctx.res, ctx.next);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 403);
  assert.equal(h.findCalls('conversation', 'delete').length, 0);

  h.setMock('message.findMany', async () => []);
  ctx = h.mockHttp({ userId: 'LEADER', params: { conversationId: 'GRP-1' } });
  chat.deleteConversationForEveryone(ctx.req, ctx.res, ctx.next);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 200);
  assert.equal(h.findCalls('conversation', 'delete').length, 1);
});

test('Quản trị tài khoản (Admin): chỉ duy nhất BossGk truy cập được, chặn giả mạo chữ thường và xóa sạch tài khoản lạ', async () => {
  // 1. Tài khoản nhân viên thường hoặc giả chữ thường 'bossgk' đều bị chặn 403
  h.setMock('user.findUnique', async ({ where }) => {
    if (where.id === 'U-FAKE') return { id: 'U-FAKE', username: 'bossgk' };
    return { id: where.id, username: 'nhanvien1' };
  });

  let ctx = h.mockHttp({ userId: 'U-NORMAL' });
  await auth.adminListUsers(ctx.req, ctx.res);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 403);

  ctx = h.mockHttp({ userId: 'U-FAKE', params: { targetUserId: 'U-STRANGER' } });
  await auth.adminDeleteUser(ctx.req, ctx.res);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 403);
  assert.equal(h.findCalls('user', 'delete').length, 0);

  // 2. BossGk xem được danh sách, không thể tự xóa chính mình (400), và xóa được tài khoản lạ + thu hồi socket tức thì
  h.resetMocks();
  h.setMock('user.findUnique', async ({ where }) => {
    if (where.id === 'ID-BOSS') return { id: 'ID-BOSS', username: 'BossGk' };
    if (where.id === 'ID-STRANGER') {
      return { id: 'ID-STRANGER', username: 'nguoi_la', displayName: 'Người Lạ', avatarUrl: null };
    }
    return null;
  });
  h.setMock('user.findMany', async () => [
    { id: 'ID-BOSS', username: 'BossGk', displayName: 'Boss Giao' },
    { id: 'ID-STRANGER', username: 'nguoi_la', displayName: 'Người Lạ' }
  ]);

  ctx = h.mockHttp({ userId: 'ID-BOSS' });
  await auth.adminListUsers(ctx.req, ctx.res);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 200);
  assert.equal(ctx.res.body.total, 2);

  // Chặn tự xóa chính BossGk
  ctx = h.mockHttp({ userId: 'ID-BOSS', params: { targetUserId: 'ID-BOSS' } });
  await auth.adminDeleteUser(ctx.req, ctx.res);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 400);
  assert.equal(h.findCalls('user', 'delete').length, 0);

  // Xóa tài khoản lạ thành công: ngắt socket của người lạ + dọn phòng 1-1
  const kickedEvents = [];
  const fakeStrangerSocket = {
    id: 'stranger-sock',
    emit: (ev) => kickedEvents.push(ev),
    disconnect: () => kickedEvents.push('disconnected')
  };
  const io = {
    in: () => ({ fetchSockets: async () => [fakeStrangerSocket] }),
    emit: () => {},
    to: () => ({ emit: () => {} })
  };
  h.setMock('conversation.findMany', async () => [
    { id: 'DM-STRANGER', isGroup: false, members: [{ userId: 'ID-STRANGER' }, { userId: 'ID-BOSS' }] }
  ]);

  ctx = h.mockHttp({ userId: 'ID-BOSS', io, params: { targetUserId: 'ID-STRANGER' } });
  await auth.adminDeleteUser(ctx.req, ctx.res);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 200);
  assert.equal(h.findCalls('conversation', 'deleteMany').length, 1);
  assert.equal(h.findCalls('user', 'delete').length, 1);
  assert.deepEqual(kickedEvents, ['force-logout', 'disconnected']);
});

test('Gắn thẻ phân loại hội thoại: người ngoài bị chặn 403, thành viên gắn/gỡ và đồng bộ realtime', async () => {
  h.setMock('conversationMember.findUnique', async ({ where }) =>
    where.conversationId_userId.userId === 'U-MEMBER' ? member('C-TAG', 'U-MEMBER') : null
  );
  h.setMock('conversationMember.update', async ({ data }) => ({
    conversationId: 'C-TAG',
    userId: 'U-MEMBER',
    ...data
  }));

  // Người ngoài phòng bị chặn 403
  let ctx = h.mockHttp({
    userId: 'U-OUTSIDER',
    params: { conversationId: 'C-TAG' },
    body: { tagId: 'customer' }
  });
  chat.setConversationCategoryTag(ctx.req, ctx.res, ctx.next);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 403);
  assert.equal(h.findCalls('conversationMember', 'update').length, 0);

  // Thành viên gắn thẻ hợp lệ
  const syncedEvents = [];
  const io = {
    to: (room) => ({
      emit: (ev, payload) => syncedEvents.push({ room, ev, payload })
    })
  };
  ctx = h.mockHttp({
    userId: 'U-MEMBER',
    io,
    params: { conversationId: 'C-TAG' },
    body: { tagId: 'customer' }
  });
  chat.setConversationCategoryTag(ctx.req, ctx.res, ctx.next);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 200);
  assert.equal(ctx.res.body.categoryTagId, 'customer');
  assert.equal(syncedEvents.length, 1);
  assert.equal(syncedEvents[0].room, 'user-U-MEMBER');
  assert.equal(syncedEvents[0].ev, 'conversation-tag-sync');
  assert.equal(syncedEvents[0].payload.categoryTagId, 'customer');
});

test('Quản lý thẻ phân loại cá nhân: lưu danh sách thẻ hợp lệ và dọn thẻ mồ côi', async () => {
  h.setMock('user.update', async ({ data }) => ({ id: 'U1', ...data }));
  h.setMock('conversationMember.updateMany', async () => ({ count: 1 }));

  // Danh sách rỗng bị từ chối 400
  let ctx = h.mockHttp({ userId: 'U1', body: { tags: [] } });
  await auth.updateCategoryTags(ctx.req, ctx.res);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 400);

  // Cập nhật danh sách thẻ tùy chỉnh hợp lệ
  const customTags = [
    { id: 'vip_client', name: '  Khách VIP  ', color: '#EF4444' },
    { id: 'work', name: 'Công việc', color: '#f97316' }
  ];
  ctx = h.mockHttp({ userId: 'U1', body: { tags: customTags } });
  await auth.updateCategoryTags(ctx.req, ctx.res);
  await ctx.done;
  assert.equal(ctx.res.statusCode, 200);
  assert.equal(ctx.res.body.categoryTags.length, 2);
  assert.equal(ctx.res.body.categoryTags[0].name, 'Khách VIP');
  assert.equal(ctx.res.body.categoryTags[0].color, '#ef4444');
  assert.equal(h.findCalls('user', 'update').length, 1);
  assert.equal(h.findCalls('conversationMember', 'updateMany').length, 1);
});
