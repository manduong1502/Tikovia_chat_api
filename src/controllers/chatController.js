const prisma = require('../db');
const asyncHandler = require('../utils/asyncHandler');
const { deleteLocalFile, isValidAvatarUrl, BASE_UPLOAD_DIR } = require('../utils/storage');
const { enrichImageMessagesWithSize } = require('../utils/imageSize');
const { sendNotificationHelper } = require('./pushController');

const SYSTEM_USER_IDS = [
  '00000000-0000-0000-0000-000000000000',
  '00000000-0000-0000-0000-000000000001'
];

/**
 * Đồng bộ trạng thái "đã đọc" sang mọi thiết bị khác của cùng người dùng
 * VÀ phát sự kiện realtime `member-read` cho các thành viên khác trong phòng để hiển thị avatar đã xem kiểu Messenger
 */
function emitReadSync(req, userId, conversationId, readAt) {
  const io = req.app.get('io');
  if (!io) return;
  const iso = (readAt || new Date()).toISOString();
  io.to(`user-${userId}`).emit('conversation-read-sync', {
    conversationId,
    lastReadAt: iso
  });
  prisma.conversationMember
    .findMany({
      where: { conversationId },
      select: { userId: true }
    })
    .then((members) => {
      members.forEach((m) => {
        io.to(`user-${m.userId}`).emit('member-read', {
          conversationId,
          userId,
          lastReadAt: iso
        });
      });
    })
    .catch(() => {});
}

// Tạo cuộc trò chuyện mới (1v1 hoặc nhóm)
const createConversation = asyncHandler(async (req, res) => {
  const { name, isGroup, memberIds, userIds, avatarUrl } = req.body;
  const rawMemberIds = memberIds || userIds;
  const currentUserId = req.userId;

  if (!rawMemberIds || !Array.isArray(rawMemberIds) || rawMemberIds.length === 0) {
    return res.status(400).json({ error: 'Danh sách thành viên không hợp lệ' });
  }

  if (rawMemberIds.length > 500) {
    return res.status(400).json({ error: 'Số lượng thành viên vượt quá giới hạn cho phép (500)' });
  }

  // Chỉ giữ lại các tài khoản người dùng thật đang tồn tại (loại bỏ ID rác và tài khoản hệ thống ảo)
  const requestedIds = Array.from(new Set(rawMemberIds.map((id) => String(id))));
  const existingUsers = await prisma.user.findMany({
    where: { id: { in: requestedIds, notIn: SYSTEM_USER_IDS } },
    select: { id: true }
  });
  const validMemberIds = existingUsers.map((u) => u.id).filter((id) => id !== currentUserId);

  if (validMemberIds.length === 0) {
    return res.status(400).json({ error: 'Không tìm thấy thành viên hợp lệ để tạo cuộc trò chuyện' });
  }

  // Luôn bao gồm người tạo
  const allMemberIds = Array.from(new Set([currentUserId, ...validMemberIds]));

  // Nếu là chat 1v1, kiểm tra xem đã tồn tại chưa
  if (!isGroup && allMemberIds.length === 2) {
    const otherUserId = allMemberIds.find((id) => id !== currentUserId);
    const existing = await prisma.conversation.findFirst({
      where: {
        isGroup: false,
        AND: [
          { members: { some: { userId: currentUserId } } },
          { members: { some: { userId: otherUserId } } }
        ]
      },
      include: {
        members: {
          include: {
            user: {
              select: {
                id: true,
                username: true,
                displayName: true,
                avatarUrl: true,
                status: true,
                lastSeen: true
              }
            }
          }
        }
      }
    });

    if (existing) {
      await prisma.conversationMember
        .updateMany({
          where: { conversationId: existing.id, userId: currentUserId, deletedAt: { not: null } },
          data: { deletedAt: null }
        })
        .catch(() => {});
      return res.json(existing);
    }
  }

  if (avatarUrl && !isValidAvatarUrl(avatarUrl)) {
    return res.status(400).json({ error: 'Đường dẫn ảnh đại diện nhóm không hợp lệ' });
  }

  // Tạo cuộc trò chuyện mới (Để avatarUrl = null nếu chưa tải ảnh để Avatar.jsx tự vẽ chữ cái đầu tức thì, không phụ thuộc mạng quốc tế dicebear.com)
  const conversation = await prisma.conversation.create({
    data: {
      name: isGroup ? String(name || 'Nhóm mới').trim().slice(0, 100) : null,
      isGroup: Boolean(isGroup),
      avatarUrl: avatarUrl || null,
      createdById: currentUserId,
      members: {
        create: allMemberIds.map((userId) => ({
          userId,
          role: userId === currentUserId ? 'creator' : 'member'
        }))
      }
    },
    include: {
      members: {
        include: {
          user: {
            select: {
              id: true,
              username: true,
              displayName: true,
              avatarUrl: true,
              status: true,
              lastSeen: true
            }
          }
        }
      }
    }
  });

  // Phát sự kiện realtime cho tất cả thành viên khi có cuộc hội thoại mới
  const io = req.app.get('io');
  if (io) {
    conversation.members.forEach((member) => {
      io.to(`user-${member.userId}`).emit('conversation-updated', {
        conversationId: conversation.id
      });
    });
  }

  // Nếu tạo nhóm mới, gửi thông báo đẩy (Web Push) cho các thành viên được thêm vào nhóm
  if (conversation.isGroup) {
    const creatorMember = conversation.members.find((m) => m.userId === currentUserId);
    const creatorName = creatorMember?.user?.displayName || 'Đồng nghiệp';
    const otherMembers = conversation.members.filter((m) => m.userId !== currentUserId);
    otherMembers.forEach((m) => {
      sendNotificationHelper(m.userId, {
        title: `👥 Nhóm mới: ${conversation.name || 'Nhóm chat'}`,
        body: `${creatorName} vừa thêm bạn vào nhóm "${conversation.name || 'Nhóm chat'}"`,
        icon: conversation.avatarUrl || '/pwa-192x192.png',
        conversationId: conversation.id,
        data: {
          url: '/',
          conversationId: conversation.id,
          type: 'group-added'
        }
      }).catch(() => {});
    });
  }

  res.status(201).json(conversation);
});

// Lấy danh sách cuộc trò chuyện của user kèm số tin nhắn chưa đọc (unreadCount) và trạng thái tắt thông báo (isMuted)
const getConversations = asyncHandler(async (req, res) => {
  const currentUserId = req.userId;

  const memberRecords = await prisma.conversationMember.findMany({
    where: { userId: currentUserId },
    select: {
      conversationId: true,
      lastReadAt: true,
      isMuted: true,
      isPinned: true,
      pinnedAt: true,
      categoryTagId: true,
      deletedAt: true
    }
  });

  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  if (memberRecords.length === 0) {
    return res.json([]);
  }

  const conversationIds = memberRecords.map((c) => c.conversationId);
  const memberMetaMap = new Map(
    memberRecords.map((m) => [
      m.conversationId,
      {
        lastReadAt: m.lastReadAt,
        isMuted: m.isMuted,
        isPinned: Boolean(m.isPinned),
        pinnedAt: m.pinnedAt || null,
        categoryTagId: m.categoryTagId || null,
        deletedAt: m.deletedAt || null
      }
    ])
  );

  const conversations = await prisma.conversation.findMany({
    where: { id: { in: conversationIds } },
    include: {
      members: {
        include: {
          user: {
            select: {
              id: true,
              username: true,
              displayName: true,
              avatarUrl: true,
              status: true,
              lastSeen: true
            }
          }
        }
      },
      messages: {
        where: {
          deletions: {
            none: {
              userId: currentUserId
            }
          }
        },
        orderBy: { createdAt: 'desc' },
        take: 1,
        include: {
          sender: {
            select: {
              id: true,
              displayName: true
            }
          }
        }
      }
    },
    orderBy: { updatedAt: 'desc' }
  });

  // Tính toán số lượng tin nhắn chưa đọc cho TẤT CẢ hội thoại chỉ bằng 1 câu truy vấn SQL duy nhất (Khử triệt để bài toán N+1 Query)
  const unreadRows = await prisma.$queryRaw`
    SELECT m."conversationId", COUNT(*)::int AS "unreadCount"
    FROM "Message" m
    INNER JOIN "ConversationMember" cm
      ON cm."conversationId" = m."conversationId"
      AND cm."userId" = ${currentUserId}
    WHERE m."createdAt" > cm."lastReadAt"
      AND m."senderId" != ${currentUserId}
      AND m."isRecalled" = false
      AND NOT EXISTS (
        SELECT 1 FROM "MessageDeletion" md
        WHERE md."messageId" = m."id"
          AND md."userId" = ${currentUserId}
      )
    GROUP BY m."conversationId"
  `;

  const unreadMap = new Map(
    (unreadRows || []).map((row) => [row.conversationId, Number(row.unreadCount) || 0])
  );

  const enrichedConversations = conversations
    .filter((conv) => {
      const meta = memberMetaMap.get(conv.id);
      if (!meta?.deletedAt) return true;
      const latestMsg = conv.messages?.[0];
      return Boolean(latestMsg && new Date(latestMsg.createdAt) > new Date(meta.deletedAt));
    })
    .map((conv) => {
      const meta = memberMetaMap.get(conv.id) || {
        lastReadAt: new Date(0),
        isMuted: false,
        isPinned: false,
        pinnedAt: null,
        categoryTagId: null
      };
      return {
        ...conv,
        unreadCount: unreadMap.get(conv.id) || 0,
        isMuted: Boolean(meta.isMuted),
        isPinned: Boolean(meta.isPinned),
        pinnedAt: meta.pinnedAt,
        categoryTagId: meta.categoryTagId || null,
        lastReadAt: meta.lastReadAt
      };
    })
    .sort((a, b) => {
      if (Boolean(a.isPinned) !== Boolean(b.isPinned)) {
        return a.isPinned ? -1 : 1;
      }
      if (a.isPinned && b.isPinned) {
        const pa = a.pinnedAt ? new Date(a.pinnedAt).getTime() : 0;
        const pb = b.pinnedAt ? new Date(b.pinnedAt).getTime() : 0;
        if (pb !== pa) return pb - pa;
      }
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });

  res.json(enrichedConversations);
});

// Lấy lịch sử tin nhắn
const getMessages = asyncHandler(async (req, res) => {
  const { conversationId } = req.params;
  const currentUserId = req.userId;

  const isMember = await prisma.conversationMember.findUnique({
    where: {
      conversationId_userId: {
        conversationId,
        userId: currentUserId
      }
    }
  });

  if (!isMember) {
    return res.status(403).json({ error: 'Bạn không có quyền truy cập cuộc trò chuyện này' });
  }

  const limitVal = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  const beforeId = req.query.before;
  const searchQuery = req.query.search ? String(req.query.search).trim() : '';

  const queryOptions = {
    where: {
      conversationId,
      deletions: {
        none: {
          userId: currentUserId
        }
      },
      ...(searchQuery
        ? {
            isRecalled: false,
            type: 'text',
            content: {
              contains: searchQuery,
              mode: 'insensitive'
            }
          }
        : {})
    },
    take: searchQuery ? 100 : limitVal,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    include: {
      sender: {
        select: {
          id: true,
          displayName: true,
          avatarUrl: true,
          username: true
        }
      },
      replyTo: {
        include: {
          sender: {
            select: {
              id: true,
              displayName: true,
              username: true
            }
          }
        }
      },
      reactions: {
        include: {
          user: {
            select: {
              id: true,
              displayName: true,
              username: true,
              avatarUrl: true
            }
          }
        }
      }
    }
  };

  if (beforeId && !searchQuery) {
    queryOptions.cursor = { id: beforeId };
    queryOptions.skip = 1;
  }

  const messages = await prisma.message.findMany(queryOptions);
  await enrichImageMessagesWithSize(messages, BASE_UPLOAD_DIR);

  // Khi mở xem tin nhắn mới nhất của cuộc hội thoại, tự động đánh dấu đã đọc
  if (!beforeId && !searchQuery) {
    const readAt = new Date();
    prisma.conversationMember
      .update({
        where: {
          conversationId_userId: {
            conversationId,
            userId: currentUserId
          }
        },
        data: { lastReadAt: readAt }
      })
      .then(() => emitReadSync(req, currentUserId, conversationId, readAt))
      .catch(() => {});
  }

  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.json(messages.reverse());
});

// Đánh dấu cuộc trò chuyện đã đọc
const markConversationRead = asyncHandler(async (req, res) => {
  const { conversationId } = req.params;
  const currentUserId = req.userId;

  const member = await prisma.conversationMember.findUnique({
    where: {
      conversationId_userId: {
        conversationId,
        userId: currentUserId
      }
    }
  });

  if (!member) {
    return res.status(403).json({ error: 'Bạn không phải thành viên cuộc trò chuyện này' });
  }

  const now = new Date();
  await prisma.conversationMember.update({
    where: {
      conversationId_userId: {
        conversationId,
        userId: currentUserId
      }
    },
    data: { lastReadAt: now }
  });

  emitReadSync(req, currentUserId, conversationId, now);

  res.json({ success: true, conversationId, lastReadAt: now });
});

// Bật / Tắt thông báo cho từng cuộc hội thoại
const toggleMuteConversation = asyncHandler(async (req, res) => {
  const { conversationId } = req.params;
  const currentUserId = req.userId;

  const member = await prisma.conversationMember.findUnique({
    where: {
      conversationId_userId: {
        conversationId,
        userId: currentUserId
      }
    }
  });

  if (!member) {
    return res.status(403).json({ error: 'Bạn không phải thành viên cuộc trò chuyện này' });
  }

  const nextMutedState = typeof req.body?.isMuted === 'boolean' ? req.body.isMuted : !member.isMuted;

  const updated = await prisma.conversationMember.update({
    where: {
      conversationId_userId: {
        conversationId,
        userId: currentUserId
      }
    },
    data: { isMuted: nextMutedState }
  });

  res.json({
    message: updated.isMuted ? 'Đã tắt thông báo cuộc trò chuyện' : 'Đã bật thông báo cuộc trò chuyện',
    conversationId,
    isMuted: updated.isMuted
  });
});

// Gắn hoặc gỡ thẻ phân loại (kiểu Zalo) cho từng cuộc hội thoại của người dùng hiện tại
const setConversationCategoryTag = asyncHandler(async (req, res) => {
  const { conversationId } = req.params;
  const currentUserId = req.userId;

  const member = await prisma.conversationMember.findUnique({
    where: {
      conversationId_userId: {
        conversationId,
        userId: currentUserId
      }
    }
  });

  if (!member) {
    return res.status(403).json({ error: 'Bạn không phải thành viên cuộc trò chuyện này' });
  }

  const rawTagId = req.body?.tagId;
  const nextTagId =
    typeof rawTagId === 'string' && rawTagId.trim()
      ? rawTagId.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || null
      : null;

  await prisma.conversationMember.update({
    where: {
      conversationId_userId: {
        conversationId,
        userId: currentUserId
      }
    },
    data: { categoryTagId: nextTagId }
  });

  const io = req.app.get('io');
  if (io) {
    io.to(`user-${currentUserId}`).emit('conversation-tag-sync', {
      conversationId,
      categoryTagId: nextTagId
    });
  }

  res.json({
    message: nextTagId ? 'Đã gắn thẻ phân loại cho cuộc hội thoại' : 'Đã gỡ thẻ phân loại',
    conversationId,
    categoryTagId: nextTagId
  });
});

// Đổi biệt danh của thành viên trong đoạn chat
const setNickname = asyncHandler(async (req, res) => {
  const { conversationId } = req.params;
  const { targetUserId, nickname } = req.body;
  const currentUserId = req.userId;

  if (!targetUserId) {
    return res.status(400).json({ error: 'Thiếu mã người dùng cần đổi biệt danh' });
  }

  const cleanNickname = nickname ? String(nickname).trim() : null;
  if (cleanNickname && cleanNickname.length > 50) {
    return res.status(400).json({ error: 'Biệt danh không được vượt quá 50 ký tự' });
  }

  const [isMember, targetMember] = await Promise.all([
    prisma.conversationMember.findUnique({
      where: {
        conversationId_userId: {
          conversationId,
          userId: currentUserId
        }
      }
    }),
    prisma.conversationMember.findUnique({
      where: {
        conversationId_userId: {
          conversationId,
          userId: String(targetUserId)
        }
      }
    })
  ]);

  if (!isMember || !targetMember) {
    return res.status(403).json({ error: 'Không có quyền thực hiện thao tác này' });
  }

  const updatedMember = await prisma.conversationMember.update({
    where: {
      conversationId_userId: {
        conversationId,
        userId: String(targetUserId)
      }
    },
    data: { nickname: cleanNickname }
  });

  const io = req.app.get('io');
  if (io) {
    const members = await prisma.conversationMember.findMany({
      where: { conversationId },
      select: { userId: true }
    });
    members.forEach((m) => {
      io.to(`user-${m.userId}`).emit('conversation-updated', { conversationId });
    });
  }

  res.json({ message: 'Đổi biệt danh thành công', member: updatedMember });
});

// Ghim / Bỏ ghim tin nhắn
const togglePinMessage = asyncHandler(async (req, res) => {
  const { messageId } = req.params;
  const currentUserId = req.userId;

  const message = await prisma.message.findUnique({
    where: { id: messageId }
  });

  if (!message) {
    return res.status(404).json({ error: 'Không tìm thấy tin nhắn' });
  }

  const isMember = await prisma.conversationMember.findUnique({
    where: {
      conversationId_userId: {
        conversationId: message.conversationId,
        userId: currentUserId
      }
    }
  });

  if (!isMember) {
    return res.status(403).json({ error: 'Bạn không có quyền ghim tin nhắn trong cuộc trò chuyện này' });
  }

  const updated = await prisma.message.update({
    where: { id: messageId },
    data: {
      isPinned: !message.isPinned,
      pinnedBy: !message.isPinned ? currentUserId : null,
      pinnedAt: !message.isPinned ? new Date() : null
    },
    include: {
      sender: {
        select: {
          id: true,
          displayName: true,
          avatarUrl: true,
          username: true
        }
      }
    }
  });

  const io = req.app.get('io');
  if (io) {
    const members = await prisma.conversationMember.findMany({
      where: { conversationId: message.conversationId },
      select: { userId: true }
    });
    members.forEach((m) => {
      io.to(`user-${m.userId}`).emit('message-pinned', updated);
    });
  }

  res.json({
    message: updated.isPinned ? 'Đã ghim tin nhắn' : 'Đã bỏ ghim tin nhắn',
    chatMessage: updated
  });
});

// Lấy toàn bộ danh sách tin nhắn đang được ghim của cuộc trò chuyện (kể cả các tin ghim cũ nằm ngoài 50 tin gần nhất)
const getPinnedMessages = asyncHandler(async (req, res) => {
  const { conversationId } = req.params;
  const currentUserId = req.userId;

  const isMember = await prisma.conversationMember.findUnique({
    where: {
      conversationId_userId: {
        conversationId,
        userId: currentUserId
      }
    }
  });

  if (!isMember) {
    return res.status(403).json({ error: 'Bạn không có quyền truy cập cuộc trò chuyện này' });
  }

  const pinned = await prisma.message.findMany({
    where: {
      conversationId,
      isPinned: true,
      isRecalled: false,
      deletions: {
        none: {
          userId: currentUserId
        }
      }
    },
    orderBy: [{ pinnedAt: 'desc' }, { createdAt: 'desc' }],
    take: 100,
    include: {
      sender: {
        select: {
          id: true,
          displayName: true,
          avatarUrl: true,
          username: true
        }
      }
    }
  });

  res.json(pinned);
});

// Tạo nhắc hẹn (Hỗ trợ tạo trực tiếp trong cuộc trò chuyện kèm tin nhắn loại 'reminder')
const createReminder = asyncHandler(async (req, res) => {
  const { conversationId, messageId, title, remindAt, replyToId } = req.body;
  const currentUserId = req.userId;

  if (!title || !String(title).trim() || !remindAt) {
    return res.status(400).json({ error: 'Vui lòng điền đầy đủ tiêu đề và thời gian hẹn' });
  }

  const parsedDate = new Date(remindAt);
  if (Number.isNaN(parsedDate.getTime())) {
    return res.status(400).json({ error: 'Thời gian nhắc hẹn không hợp lệ' });
  }

  let targetConversationId = conversationId || null;
  let existingMessage = null;

  // Nếu gửi kèm messageId thật (không phải mock id cũ), kiểm tra tin nhắn đó
  if (messageId && messageId !== 'reminder_mock_id') {
    existingMessage = await prisma.message.findUnique({
      where: { id: messageId }
    });
    if (!existingMessage && !targetConversationId) {
      return res.status(404).json({ error: 'Không tìm thấy tin nhắn hoặc cuộc hội thoại liên quan' });
    }
    if (existingMessage && !targetConversationId) {
      targetConversationId = existingMessage.conversationId;
    }
  }

  if (!targetConversationId) {
    return res.status(400).json({ error: 'Thiếu mã cuộc trò chuyện (conversationId)' });
  }

  const isMember = await prisma.conversationMember.findUnique({
    where: {
      conversationId_userId: {
        conversationId: targetConversationId,
        userId: currentUserId
      }
    }
  });

  if (!isMember) {
    return res.status(403).json({ error: 'Bạn không có quyền tạo nhắc hẹn trong cuộc trò chuyện này' });
  }

  if (existingMessage && existingMessage.conversationId !== targetConversationId) {
    return res.status(403).json({ error: 'Tin nhắn liên kết không thuộc cuộc trò chuyện này' });
  }

  let safeReplyToId = null;
  if (replyToId) {
    const replyTarget = await prisma.message.findUnique({
      where: { id: String(replyToId) },
      select: { id: true, conversationId: true }
    });
    if (replyTarget && replyTarget.conversationId === targetConversationId) {
      safeReplyToId = replyTarget.id;
    }
  }

  const cleanTitle = String(title).trim().slice(0, 200);

  const { reminder, createdMessage } = await prisma.$transaction(async (tx) => {
    let msgRecord = existingMessage;

    if (!msgRecord) {
      msgRecord = await tx.message.create({
        data: {
          conversationId: targetConversationId,
          senderId: currentUserId,
          type: 'reminder',
          content: cleanTitle,
          metadata: JSON.stringify({
            remindAt: parsedDate.toISOString(),
            title: cleanTitle
          }),
          replyToId: safeReplyToId
        },
        include: {
          sender: {
            select: {
              id: true,
              displayName: true,
              avatarUrl: true,
              username: true
            }
          },
          replyTo: {
            include: {
              sender: {
                select: {
                  id: true,
                  displayName: true,
                  username: true
                }
              }
            }
          },
          reactions: true
        }
      });

      await tx.conversation.update({
        where: { id: targetConversationId },
        data: { updatedAt: new Date() }
      });
    }

    const rem = await tx.reminder.create({
      data: {
        conversationId: targetConversationId,
        messageId: msgRecord.id,
        creatorId: currentUserId,
        title: cleanTitle,
        remindAt: parsedDate,
        status: 'pending'
      }
    });

    return { reminder: rem, createdMessage: existingMessage ? null : msgRecord };
  });

  // Phát sự kiện tin nhắn nhắc hẹn mới cho toàn bộ thành viên trong hội thoại
  const io = req.app.get('io');
  if (io && createdMessage) {
    const members = await prisma.conversationMember.findMany({
      where: { conversationId: targetConversationId },
      select: { userId: true }
    });
    members.forEach((m) => {
      io.to(`user-${m.userId}`).emit('receive-message', createdMessage);
    });
  }

  res.status(201).json({
    ...reminder,
    chatMessage: createdMessage
  });
});

// Lấy kho dữ liệu media (Ảnh, File, Link) của cuộc hội thoại
const getMediaGallery = asyncHandler(async (req, res) => {
  const { conversationId } = req.params;
  const currentUserId = req.userId;

  const isMember = await prisma.conversationMember.findUnique({
    where: {
      conversationId_userId: {
        conversationId,
        userId: currentUserId
      }
    }
  });

  if (!isMember) {
    return res.status(403).json({ error: 'Không có quyền truy cập' });
  }

  const messages = await prisma.message.findMany({
    where: {
      conversationId,
      isRecalled: false,
      deletions: {
        none: {
          userId: currentUserId
        }
      },
      type: { in: ['image', 'file', 'text'] }
    },
    select: {
      id: true,
      type: true,
      content: true,
      createdAt: true,
      metadata: true,
      sender: {
        select: {
          displayName: true
        }
      }
    },
    orderBy: { createdAt: 'desc' },
    take: 300
  });

  const images = [];
  const files = [];
  const links = [];

  const urlRegex = /(https?:\/\/[^\s]+)/gi;

  messages.forEach((msg) => {
    if (!msg.content) return;

    if (msg.type === 'image') {
      images.push({
        id: msg.id,
        url: msg.content,
        createdAt: msg.createdAt,
        senderName: msg.sender ? msg.sender.displayName : 'Hệ thống'
      });
    } else if (msg.type === 'file') {
      let meta = {};
      try {
        if (msg.metadata) meta = JSON.parse(msg.metadata);
      } catch (e) {}

      const rawFileName = meta.fileName || msg.content.substring(msg.content.lastIndexOf('/') + 1);
      const strippedFallback = rawFileName.replace(/^\d+-[a-f0-9]+-/i, '');
      const cleanFileName = meta.fileName
        ? meta.fileName
        : strippedFallback && !strippedFallback.startsWith('.')
          ? strippedFallback
          : rawFileName;

      files.push({
        id: msg.id,
        url: msg.content,
        name: cleanFileName || 'Tệp đính kèm',
        size: meta.fileSize,
        mimeType: meta.mimeType,
        createdAt: msg.createdAt,
        senderName: msg.sender ? msg.sender.displayName : 'Hệ thống'
      });
    } else if (msg.type === 'text') {
      const urlsFound = msg.content.match(urlRegex);
      if (urlsFound) {
        urlsFound.forEach((url) => {
          links.push({
            id: msg.id,
            url,
            createdAt: msg.createdAt,
            senderName: msg.sender ? msg.sender.displayName : 'Hệ thống'
          });
        });
      }
    }
  });

  res.json({ images, files, links });
});

// Xóa tin nhắn phía tôi
const deleteMessageForMe = asyncHandler(async (req, res) => {
  const { messageId } = req.params;
  const currentUserId = req.userId;

  const message = await prisma.message.findUnique({
    where: { id: messageId }
  });

  if (!message) {
    return res.status(404).json({ error: 'Không tìm thấy tin nhắn' });
  }

  const isMember = await prisma.conversationMember.findUnique({
    where: {
      conversationId_userId: {
        conversationId: message.conversationId,
        userId: currentUserId
      }
    }
  });

  if (!isMember) {
    return res.status(403).json({ error: 'Không có quyền thực hiện thao tác này' });
  }

  await prisma.messageDeletion.upsert({
    where: {
      messageId_userId: {
        messageId,
        userId: currentUserId
      }
    },
    update: {},
    create: {
      messageId,
      userId: currentUserId
    }
  });

  res.json({ message: 'Đã xóa tin nhắn đối với bạn', messageId });
});

// Xóa hàng loạt tin nhắn đã chọn ở phía tôi (chế độ Chọn nhiều tin nhắn kiểu Zalo)
const bulkDeleteMessagesForMe = asyncHandler(async (req, res) => {
  const currentUserId = req.userId;
  const rawIds = req.body?.messageIds;

  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    return res.status(400).json({ error: 'Danh sách tin nhắn cần xóa không hợp lệ' });
  }
  if (rawIds.length > 200) {
    return res.status(400).json({ error: 'Mỗi lần chỉ có thể xóa tối đa 200 tin nhắn' });
  }

  const uniqueIds = Array.from(new Set(rawIds.map((id) => String(id).trim()).filter(Boolean)));
  const foundMessages = await prisma.message.findMany({
    where: { id: { in: uniqueIds } },
    select: { id: true, conversationId: true }
  });

  if (foundMessages.length === 0) {
    return res.json({ message: 'Đã xóa các tin nhắn đã chọn', deletedIds: [] });
  }

  const convIds = Array.from(new Set(foundMessages.map((m) => m.conversationId)));
  const memberships = await prisma.conversationMember.findMany({
    where: {
      userId: currentUserId,
      conversationId: { in: convIds }
    },
    select: { conversationId: true }
  });

  const allowedConvSet = new Set(memberships.map((m) => m.conversationId));
  if (convIds.some((cid) => !allowedConvSet.has(cid))) {
    return res.status(403).json({ error: 'Bạn không có quyền thao tác trên tin nhắn thuộc phòng khác' });
  }

  const validIds = foundMessages.map((m) => m.id);
  await prisma.messageDeletion.createMany({
    data: validIds.map((messageId) => ({
      messageId,
      userId: currentUserId
    })),
    skipDuplicates: true
  });

  return res.json({
    message: `Đã xóa ${validIds.length} tin nhắn ở phía bạn`,
    deletedIds: validIds
  });
});

// Ghim hoặc bỏ ghim cuộc hội thoại lên đầu danh sách của riêng người dùng hiện tại
const togglePinConversation = asyncHandler(async (req, res) => {
  const { conversationId } = req.params;
  const currentUserId = req.userId;

  const member = await prisma.conversationMember.findUnique({
    where: {
      conversationId_userId: {
        conversationId,
        userId: currentUserId
      }
    }
  });

  if (!member) {
    return res.status(403).json({ error: 'Bạn không phải thành viên cuộc hội thoại này' });
  }

  const nextPinned =
    typeof req.body?.isPinned === 'boolean' ? req.body.isPinned : !Boolean(member.isPinned);
  const nextPinnedAt = nextPinned ? new Date() : null;

  await prisma.conversationMember.update({
    where: {
      conversationId_userId: {
        conversationId,
        userId: currentUserId
      }
    },
    data: {
      isPinned: nextPinned,
      pinnedAt: nextPinnedAt
    }
  });

  const io = req.app.get('io');
  if (io) {
    io.to(`user-${currentUserId}`).emit('conversation-pin-sync', {
      conversationId,
      isPinned: nextPinned,
      pinnedAt: nextPinnedAt ? nextPinnedAt.toISOString() : null
    });
  }

  return res.json({
    conversationId,
    isPinned: nextPinned,
    pinnedAt: nextPinnedAt
  });
});

// Xóa cuộc hội thoại ở phía tôi (ẩn khỏi danh sách & xóa lịch sử cũ của riêng tôi, không ảnh hưởng người khác)
const deleteConversationForMe = asyncHandler(async (req, res) => {
  const { conversationId } = req.params;
  const currentUserId = req.userId;

  const member = await prisma.conversationMember.findUnique({
    where: {
      conversationId_userId: {
        conversationId,
        userId: currentUserId
      }
    }
  });

  if (!member) {
    return res.status(403).json({ error: 'Bạn không phải thành viên cuộc hội thoại này' });
  }

  const existingMsgs = await prisma.message.findMany({
    where: {
      conversationId,
      deletions: { none: { userId: currentUserId } }
    },
    select: { id: true }
  });

  if (existingMsgs.length > 0) {
    await prisma.messageDeletion.createMany({
      data: existingMsgs.map((m) => ({
        messageId: m.id,
        userId: currentUserId
      })),
      skipDuplicates: true
    });
  }

  const now = new Date();
  await prisma.conversationMember.update({
    where: {
      conversationId_userId: {
        conversationId,
        userId: currentUserId
      }
    },
    data: {
      deletedAt: now,
      lastReadAt: now,
      isPinned: false,
      pinnedAt: null
    }
  });

  const io = req.app.get('io');
  if (io) {
    io.to(`user-${currentUserId}`).emit('conversation-deleted-for-me', {
      conversationId
    });
  }

  return res.json({
    deleted: true,
    conversationId
  });
});

// Xóa vĩnh viễn cuộc hội thoại cho TẤT CẢ các phía (1-1: bất kỳ thành viên nào trong 2 người; Nhóm: chỉ Trưởng nhóm)
const deleteConversationForEveryone = asyncHandler(async (req, res) => {
  const { conversationId } = req.params;
  const currentUserId = req.userId;

  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: {
      members: true
    }
  });

  if (!conversation) {
    return res.status(404).json({ error: 'Không tìm thấy cuộc hội thoại' });
  }

  const currentMember = conversation.members.find((m) => m.userId === currentUserId);
  if (!currentMember) {
    return res.status(403).json({ error: 'Bạn không phải thành viên cuộc hội thoại này' });
  }

  if (conversation.isGroup) {
    const isCreator =
      conversation.createdById === currentUserId || currentMember.role === 'creator';
    if (!isCreator) {
      return res.status(403).json({
        error: 'Trong nhóm chat, chỉ Trưởng nhóm mới có quyền xóa toàn bộ nhóm cho tất cả thành viên'
      });
    }
  }

  // Ghi nhận các tệp đính kèm cục bộ trong phòng này để dọn ổ cứng SSD sau khi xóa bản ghi CSDL
  const localMediaMsgs = await prisma.message.findMany({
    where: {
      conversationId,
      type: { in: ['image', 'file', 'voice'] },
      content: { startsWith: '/api/uploads/' }
    },
    select: { content: true }
  });

  const memberUserIds = conversation.members.map((m) => m.userId);
  const oldGroupAvatar =
    conversation.isGroup &&
    typeof conversation.avatarUrl === 'string' &&
    conversation.avatarUrl.startsWith('/api/uploads/avatars/')
      ? conversation.avatarUrl
      : null;

  await prisma.conversation.delete({
    where: { id: conversationId }
  });

  // Dọn tệp trên SSD nếu không còn bất kỳ tin nhắn chuyển tiếp nào ở phòng khác tham chiếu tới
  const uniqueMediaUrls = Array.from(
    new Set(localMediaMsgs.map((m) => m.content).filter(Boolean))
  );
  uniqueMediaUrls.forEach((fileUrl) => {
    prisma.message
      .count({ where: { content: fileUrl } })
      .then((refCount) => {
        if (refCount === 0) {
          deleteLocalFile(fileUrl).catch(() => {});
        }
      })
      .catch(() => {});
  });
  if (oldGroupAvatar) {
    deleteLocalFile(oldGroupAvatar, 'avatars').catch(() => {});
  }

  const io = req.app.get('io');
  if (io) {
    memberUserIds.forEach((mId) => {
      try {
        io.in(`user-${mId}`).socketsLeave(conversationId);
      } catch (e) {}
      io.to(`user-${mId}`).emit('conversation-removed', {
        conversationId,
        deletedBy: currentUserId
      });
    });
  }

  return res.json({
    deleted: true,
    scope: 'everyone',
    conversationId
  });
});

// Thêm thành viên vào nhóm (Hỗ trợ cả memberIds và userIds từ client)
const addGroupMembers = asyncHandler(async (req, res) => {
  const { conversationId } = req.params;
  const rawMemberIds = req.body.memberIds || req.body.userIds;
  const currentUserId = req.userId;

  if (!rawMemberIds || !Array.isArray(rawMemberIds) || rawMemberIds.length === 0) {
    return res.status(400).json({ error: 'Danh sách thành viên không hợp lệ' });
  }

  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: {
      members: true
    }
  });

  if (!conversation) {
    return res.status(404).json({ error: 'Không tìm thấy cuộc hội thoại' });
  }

  if (!conversation.isGroup) {
    return res.status(400).json({ error: 'Không thể thêm thành viên vào cuộc trò chuyện cá nhân' });
  }

  const isMember = conversation.members.some((m) => m.userId === currentUserId);
  if (!isMember) {
    return res.status(403).json({ error: 'Bạn không có quyền thực hiện thao tác này' });
  }

  const existingUserIds = new Set(conversation.members.map((m) => m.userId));
  const candidateIds = Array.from(new Set(rawMemberIds.map((id) => String(id)))).filter(
    (id) => !existingUserIds.has(id)
  );
  const realUsers = candidateIds.length
    ? await prisma.user.findMany({
        where: { id: { in: candidateIds, notIn: SYSTEM_USER_IDS } },
        select: { id: true }
      })
    : [];
  const newMemberIds = realUsers.map((u) => u.id);

  if (newMemberIds.length === 0) {
    return res.status(400).json({ error: 'Tất cả thành viên được chọn đã ở trong nhóm' });
  }

  await prisma.conversationMember.createMany({
    data: newMemberIds.map((userId) => ({
      conversationId,
      userId,
      role: 'member'
    })),
    skipDuplicates: true
  });

  const newUsers = await prisma.user.findMany({
    where: { id: { in: newMemberIds } },
    select: { displayName: true }
  });
  const newNames = newUsers.map((u) => u.displayName);

  const currentUser = await prisma.user.findUnique({
    where: { id: currentUserId },
    select: { displayName: true }
  });

  const systemContent = `${currentUser?.displayName || 'Thành viên'} đã thêm ${newNames.join(', ')} vào nhóm`;
  const systemMsg = await prisma.message.create({
    data: {
      conversationId,
      senderId: currentUserId,
      type: 'text',
      content: systemContent
    },
    include: {
      sender: {
        select: {
          id: true,
          displayName: true,
          avatarUrl: true,
          username: true
        }
      }
    }
  });

  const updatedConv = await prisma.conversation.update({
    where: { id: conversationId },
    data: { updatedAt: new Date() },
    include: {
      members: {
        include: {
          user: {
            select: {
              id: true,
              username: true,
              displayName: true,
              avatarUrl: true,
              status: true,
              lastSeen: true
            }
          }
        }
      }
    }
  });

  const io = req.app.get('io');
  if (io) {
    updatedConv.members.forEach((member) => {
      io.to(`user-${member.userId}`).emit('receive-message', systemMsg);
      io.to(`user-${member.userId}`).emit('conversation-updated', { conversationId });
    });
  }

  // Gửi Web Push thông báo cho các thành viên mới được thêm vào nhóm
  newMemberIds.forEach((newUserId) => {
    sendNotificationHelper(newUserId, {
      title: `👥 ${updatedConv.name || 'Nhóm chat'}`,
      body: `${currentUser?.displayName || 'Thành viên'} vừa thêm bạn vào nhóm`,
      icon: updatedConv.avatarUrl || '/pwa-192x192.png',
      conversationId,
      data: {
        url: '/',
        conversationId,
        type: 'group-added'
      }
    }).catch(() => {});
  });

  res.status(200).json(updatedConv);
});

// Xóa thành viên hoặc rời nhóm (Có tự động chuyển quyền Trưởng nhóm nếu người tạo rời nhóm)
const removeGroupMember = asyncHandler(async (req, res) => {
  const { conversationId, userId } = req.params;
  const currentUserId = req.userId;

  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: {
      members: true
    }
  });

  if (!conversation) {
    return res.status(404).json({ error: 'Không tìm thấy cuộc hội thoại' });
  }

  if (!conversation.isGroup) {
    return res.status(400).json({ error: 'Thao tác chỉ áp dụng cho nhóm chat' });
  }

  const targetMember = conversation.members.find((m) => m.userId === userId);
  if (!targetMember) {
    return res.status(400).json({ error: 'Người dùng không phải thành viên nhóm này' });
  }

  const isSelf = userId === currentUserId;
  const isCreator = conversation.createdById === currentUserId;

  if (!isSelf && !isCreator) {
    return res.status(403).json({ error: 'Chỉ Trưởng nhóm mới có quyền xóa thành viên' });
  }

  await prisma.conversationMember.delete({
    where: {
      conversationId_userId: {
        conversationId,
        userId
      }
    }
  });

  // Gỡ mọi thiết bị của người vừa rời/bị mời khỏi phòng realtime của nhóm (không còn nhận tín hiệu "đang gõ...")
  const ioForLeave = req.app.get('io');
  if (ioForLeave) {
    try {
      ioForLeave.in(`user-${userId}`).socketsLeave(conversationId);
    } catch (e) {}
  }

  const remainingMembers = conversation.members
    .filter((m) => m.userId !== userId)
    .sort((a, b) => new Date(a.joinedAt) - new Date(b.joinedAt));

  // Nếu không còn thành viên nào trong nhóm, xóa nhóm
  if (remainingMembers.length === 0) {
    await prisma.conversation.delete({ where: { id: conversationId } });
    const io = req.app.get('io');
    if (io) {
      io.to(`user-${userId}`).emit('conversation-removed', { conversationId });
    }
    return res.status(200).json({ deleted: true, conversationId });
  }

  // Nếu Trưởng nhóm tự rời nhóm, chuyển quyền Trưởng nhóm cho thành viên lâu năm nhất còn lại
  let nextCreatorId = conversation.createdById;
  if (isSelf && isCreator) {
    nextCreatorId = remainingMembers[0].userId;
    await prisma.conversationMember.update({
      where: {
        conversationId_userId: {
          conversationId,
          userId: nextCreatorId
        }
      },
      data: { role: 'creator' }
    });
  }

  const targetUser = await prisma.user.findUnique({
    where: { id: userId },
    select: { displayName: true }
  });
  const currentUser = await prisma.user.findUnique({
    where: { id: currentUserId },
    select: { displayName: true }
  });

  const systemContent = isSelf
    ? `${targetUser?.displayName || 'Thành viên'} đã rời khỏi nhóm`
    : `${currentUser?.displayName || 'Trưởng nhóm'} đã mời ${targetUser?.displayName || 'thành viên'} ra khỏi nhóm`;

  const systemMsg = await prisma.message.create({
    data: {
      conversationId,
      senderId: currentUserId,
      type: 'text',
      content: systemContent
    },
    include: {
      sender: {
        select: {
          id: true,
          displayName: true,
          avatarUrl: true,
          username: true
        }
      }
    }
  });

  const updatedConv = await prisma.conversation.update({
    where: { id: conversationId },
    data: {
      createdById: nextCreatorId,
      updatedAt: new Date()
    },
    include: {
      members: {
        include: {
          user: {
            select: {
              id: true,
              username: true,
              displayName: true,
              avatarUrl: true,
              status: true,
              lastSeen: true
            }
          }
        }
      }
    }
  });

  const io = req.app.get('io');
  if (io) {
    const allMemberIds = [userId, ...updatedConv.members.map((m) => m.userId)];
    allMemberIds.forEach((mId) => {
      io.to(`user-${mId}`).emit('receive-message', systemMsg);
      io.to(`user-${mId}`).emit('conversation-updated', { conversationId });
    });
    io.to(`user-${userId}`).emit('conversation-removed', { conversationId });
  }

  res.status(200).json(updatedConv);
});

const updateGroupDetails = asyncHandler(async (req, res) => {
  const { conversationId } = req.params;
  const { name, avatarUrl } = req.body;
  const currentUserId = req.userId;

  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: {
      members: true
    }
  });

  if (!conversation) {
    return res.status(404).json({ error: 'Không tìm thấy cuộc hội thoại' });
  }

  if (!conversation.isGroup) {
    return res.status(400).json({ error: 'Thao tác chỉ áp dụng cho nhóm chat' });
  }

  const isCreator = conversation.createdById === currentUserId;
  if (!isCreator) {
    return res.status(403).json({ error: 'Chỉ Trưởng nhóm mới có quyền sửa đổi thông tin nhóm' });
  }

  if (avatarUrl && avatarUrl !== conversation.avatarUrl && !isValidAvatarUrl(avatarUrl)) {
    return res.status(400).json({ error: 'Đường dẫn ảnh đại diện nhóm không hợp lệ' });
  }

  // Nếu thay đổi ảnh đại diện nhóm và ảnh cũ nằm trong thư mục avatars trên SSD cục bộ, xóa ảnh cũ để tiết kiệm dung lượng
  if (
    avatarUrl &&
    conversation.avatarUrl &&
    avatarUrl !== conversation.avatarUrl &&
    conversation.avatarUrl.startsWith('/api/uploads/avatars/')
  ) {
    deleteLocalFile(conversation.avatarUrl, 'avatars').catch(() => {});
  }

  const updatedConv = await prisma.conversation.update({
    where: { id: conversationId },
    data: {
      name: name ? String(name).trim().slice(0, 100) : undefined,
      avatarUrl: avatarUrl || undefined,
      updatedAt: new Date()
    },
    include: {
      members: {
        include: {
          user: {
            select: {
              id: true,
              username: true,
              displayName: true,
              avatarUrl: true,
              status: true,
              lastSeen: true
            }
          }
        }
      }
    }
  });

  const currentUser = await prisma.user.findUnique({
    where: { id: currentUserId },
    select: { displayName: true }
  });

  let systemContent = `${currentUser?.displayName || 'Trưởng nhóm'} đã cập nhật thông tin nhóm`;
  if (name && name !== conversation.name && avatarUrl && avatarUrl !== conversation.avatarUrl) {
    systemContent = `${currentUser?.displayName} đã đổi tên nhóm thành "${name}" và thay đổi ảnh đại diện nhóm`;
  } else if (name && name !== conversation.name) {
    systemContent = `${currentUser?.displayName} đã đổi tên nhóm thành "${name}"`;
  } else if (avatarUrl && avatarUrl !== conversation.avatarUrl) {
    systemContent = `${currentUser?.displayName} đã thay đổi ảnh đại diện nhóm`;
  }

  const systemMsg = await prisma.message.create({
    data: {
      conversationId,
      senderId: currentUserId,
      type: 'text',
      content: systemContent
    },
    include: {
      sender: {
        select: {
          id: true,
          displayName: true,
          avatarUrl: true,
          username: true
        }
      }
    }
  });

  const io = req.app.get('io');
  if (io) {
    updatedConv.members.forEach((member) => {
      io.to(`user-${member.userId}`).emit('receive-message', systemMsg);
      io.to(`user-${member.userId}`).emit('conversation-updated', { conversationId });
    });
  }

  res.status(200).json(updatedConv);
});

module.exports = {
  createConversation,
  getConversations,
  getMessages,
  markConversationRead,
  toggleMuteConversation,
  togglePinConversation,
  setConversationCategoryTag,
  deleteConversationForMe,
  deleteConversationForEveryone,
  setNickname,
  togglePinMessage,
  getPinnedMessages,
  createReminder,
  getMediaGallery,
  deleteMessageForMe,
  bulkDeleteMessagesForMe,
  addGroupMembers,
  removeGroupMember,
  updateGroupDetails
};
